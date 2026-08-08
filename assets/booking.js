/* The Dental Hauz — self-service booking.
   =========================================================================
   Slot first, details second. The patient commits to a time before being
   asked to fill anything in; by the time they reach the form, the only
   thing left is their name.

   The $75 short-notice fee is shown BEFORE a slot is chosen, not after.
   Springing a fee on someone who has already committed is both a poor
   experience and much harder to defend if it is ever disputed.

   No card details are collected here, deliberately. Taking a card puts the
   practice in PCI scope; if a deposit is added later it must go through a
   hosted payment element from the processor, never a field on this page.
   See strategy/05-booking-integration.md §6.

   The client walks a degradation ladder rather than failing outright.
   Every rung tells the patient the truth about what it knows, because a
   calendar that quietly serves yesterday's times is worse than one that
   admits it. platform/SPEC.md REQ-097…REQ-104.

     1  API answers                normal flow, firm confirmation
     2  API answers from the CDN   identical; the patient sees nothing
     3  API down, snapshot good    real times plus an honest "as of" badge;
                                   submissions become requests
     4  snapshot stale or absent   candidate times from the hours table;
                                   submissions become requests
     5  everything down, or JS off the call-us callout and <noscript>

   The rule the whole ladder exists to protect: never promise a firm
   confirmation we cannot keep.
   ========================================================================= */

(function () {
  'use strict';

  var root = document.getElementById('booking');
  if (!root) return;

  /* ---------------------------------------------------------------
     CONFIGURATION
     Set BOOKING_API_BASE to the chairside platform's base URL to go
     live. While it is null the mock adapter below generates realistic
     availability from the clinic's opening hours so the flow can be
     used and tested end to end.
     --------------------------------------------------------------- */
  var BOOKING_API_BASE = null;

  /* Rungs 3 and 4. The snapshot is a signed, de-identified list of free
     times sitting on the CDN, so the calendar still renders when the API
     cannot be reached. The request endpoint lives in a second region and
     only ever accepts requests — it cannot confirm anything, and the copy
     says so. Both stay null until the platform is deployed; null simply
     means the ladder stops a rung earlier. */
  var SNAPSHOT_URL = null;
  var REQUEST_MODE_URL = null;

  /* Ed25519 public key, raw 32 bytes, base64url, pinned at build time.
     platform/ARCHITECTURE.md §4. A snapshot whose signature does not
     verify is never rendered as real availability — see verifySnapshot(). */
  var SNAPSHOT_PUBLIC_KEY = null;

  /* Past this age a snapshot stops being availability and becomes a
     guess, so we stop selling from it. ARCHITECTURE.md §7. */
  var SNAPSHOT_MAX_AGE_HOURS = 24;

  var NO_SHOW_FEE = 75;
  var NOTICE_HOURS = 24;
  var CLINIC_TZ = 'America/Toronto';
  var DAYS_AHEAD = 21;
  var PHONE_DISPLAY = '(905) 470-4289';
  var PHONE_TEL = '+19054704289';

  /* Bumped whenever the consent wording changes. Old bookings keep
     evidencing what that patient actually read. strategy/05 §4. */
  var CONSENT_POLICY_VERSION = '1';

  /* The junk filter the server expects: strategy/05 §2.4, SPEC REQ-048
     and REQ-156. The client never turns anyone away on these — it reports
     them and lets the server decide. */
  var MIN_SUBMIT_MS = 3000;

  /* How long after the desk next opens a request gets an answer. This is
     what turns "we will be in touch" into a time a patient can hold us
     to, on a week where we are shut two days. SPEC REQ-105. */
  var DESK_RESPONSE_MINUTES = 30;

  /* Opening hours, 24h local clinic time. Keep in step with
     _build/parts.py — HOURS. null = closed. */
  var HOURS = {
    0: null,                 // Sunday — closed
    1: ['10:00', '18:00'],   // Monday
    2: null,                 // Tuesday
    3: ['10:00', '18:00'],   // Wednesday
    4: null,                 // Thursday
    5: ['10:00', '18:00'],   // Friday
    6: ['09:00', '18:00']    // Saturday
  };

  /* Price shown wherever the type is shown — a transparent-pricing brand
     does not hide the number at the moment of commitment.

     CONTRACT GAP, deliberate and recorded: 'secondop' has been on this
     page and in this file since launch, but strategy/05-booking-
     integration.md §1–§2 still enumerates only 'new | returning'. The
     client is right and the document is behind it; SPEC REQ-155 carries
     the amendment. Whoever implements the service must accept
     type=secondop at 45 minutes — the second-opinion page's CTA links
     book.html?type=secondop, so if the service rejects or silently
     coerces the type, those patients get the wrong length of appointment
     booked and a dentist with no time to look at their treatment plan. */
  /* `price` carries no figure while the fee menu is unconfirmed — see the
     sign-off gate in _build/fees.py. Restore the numbers here at the same
     time as FEES_CONFIRMED, or the booking flow will quote what the menu
     does not. */
  var VISIT_TYPES = {
    'new':       { minutes: 60, label: 'First visit',
                   price: 'everything included' },
    'returning': { minutes: 30, label: 'Returning patient',
                   price: 'recall examination and cleaning' },
    'secondop':  { minutes: 45, label: 'Second opinion',
                   price: 'includes x-rays' }
  };

  /* ---------------------------------------------------------------
     CLINIC TIME
     Every time on this page is a time in Markham. A patient reading it
     from Vancouver or Shanghai must see the clinic's clock, not their
     own — and, because the number alone is then ambiguous, must be told
     whose clock it is. CLINIC_TZ used to be declared and never used,
     which is how 1 p.m. in Markham reached a Vancouver screen as
     10 a.m. and a Sydney screen as the wrong day. SPEC REQ-154.
     --------------------------------------------------------------- */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  var partsFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit'
  });

  /* What the clinic's wall clock reads at instant d. */
  function clinicParts(d) {
    var out = {};
    partsFmt.formatToParts(d).forEach(function (p) {
      if (p.type !== 'literal') out[p.type] = parseInt(p.value, 10);
    });
    if (out.hour === 24) out.hour = 0;   // a couple of engines still say 24
    return out;
  }

  /* The instant at which the clinic's wall clock reads this date and time.
     Guess, measure how far the guess landed out, correct. The loop settles
     the twice-yearly hour that daylight saving deletes or repeats — which
     is exactly the hour a naive new Date(y, m, d, h) gets wrong, and
     exactly the hour that puts a November booking in the wrong chair. */
  function clinicInstant(y, monthIndex, day, hh, mm) {
    var target = Date.UTC(y, monthIndex, day, hh, mm);
    var guess = target;
    for (var i = 0; i < 3; i++) {
      var p = clinicParts(new Date(guess));
      var seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
      if (seen === target) break;
      guess += target - seen;
    }
    return new Date(guess);
  }

  /* The CLINIC's calendar date, not the viewer's. This groups slots into
     days and builds the from/to query parameters. Using the viewer's date
     filed a Saturday-evening slot under Sunday for anyone east of us, and
     asked the server for the wrong three weeks. */
  function ymd(d) {
    var p = clinicParts(d);
    return p.year + '-' + pad(p.month) + '-' + pad(p.day);
  }

  function hhmm(d) { var p = clinicParts(d); return pad(p.hour) + ':' + pad(p.minute); }

  /* Day of week in the clinic's calendar, derived from a date-only UTC
     value so no hour — and therefore no daylight-saving shift — can leak
     into it. */
  function clinicDow(d) {
    var p = clinicParts(d);
    return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  }

  /* Does this patient's own clock disagree with Markham's at this instant?
     If it agrees — Toronto, Ottawa, Montreal, New York — the label is
     noise. If it does not, the bare number is a half-truth. */
  function offsetDiffers(d) {
    var p = clinicParts(d);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) !==
           Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
  }

  function withTz(text, d) { return offsetDiffers(d) ? text + ' (Toronto time)' : text; }

  /* ---------------------------------------------------------------
     ADAPTERS
     All expose the same three methods. Swapping one for another is
     the entire integration.
     --------------------------------------------------------------- */

  /* Stable pseudo-random from a string, so the same slot is
     consistently free or taken across reloads. */
  function hashed(str) {
    var h = 2166136261;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 1000) / 1000;
  }

  var MockAdapter = {
    getAvailability: function (fromDate, days, visitType) {
      var minutes = VISIT_TYPES[visitType].minutes;
      var out = [];
      var now = new Date();
      var base = clinicParts(fromDate);

      for (var i = 0; i < days; i++) {
        /* Date-only arithmetic in UTC: adding a day here can never add or
           lose an hour, which is what makes March and November dull. */
        var day = new Date(Date.UTC(base.year, base.month - 1, base.day + i));
        var open = HOURS[day.getUTCDay()];
        if (!open) continue;

        var y = day.getUTCFullYear(), mo = day.getUTCMonth(), dd = day.getUTCDate();
        var oh = parseInt(open[0].split(':')[0], 10);
        var om = parseInt(open[0].split(':')[1], 10);
        var ch = parseInt(open[1].split(':')[0], 10);
        var cm = parseInt(open[1].split(':')[1], 10);

        /* Clinic wall time, so the mock hands back the same kind of
           instant the real service will: 10 a.m. in Markham, whoever is
           looking and from wherever. Without this the demonstration
           calendar cannot exercise the timezone path it is meant to
           prove, and a reviewer in another country sees nonsense. */
        var cursor = clinicInstant(y, mo, dd, oh, om).getTime();
        var close = clinicInstant(y, mo, dd, ch, cm).getTime();

        while (cursor + minutes * 60000 <= close) {
          var start = new Date(cursor);
          var sp = clinicParts(start);
          var key = ymd(start) + 'T' + hhmm(start) + '|' + visitType;

          /* Same-day slots need lead time; roughly a third of slots are
             already booked, weighted so evenings and Saturdays go first. */
          var tooSoon = start.getTime() < now.getTime() + 3 * 3600000;
          var dow = clinicDow(start);
          var pressure = (dow === 6 || sp.hour >= 16) ? 0.52 : 0.30;

          if (!tooSoon && hashed(key) > pressure) {
            out.push({ id: key, start: start, durationMinutes: minutes });
          }
          cursor += minutes * 60000;
        }
      }
      return Promise.resolve({ slots: out });
    },

    hold: function (slotId) {
      return Promise.resolve({ holdId: 'mock-' + slotId, expiresAt: Date.now() + 10 * 60000 });
    },

    confirm: function (payload) {
      return new Promise(function (resolve) {
        window.setTimeout(function () {
          resolve({ confirmationId: 'DH-' + String(hashed(payload.holdId)).slice(2, 8) });
        }, 550);
      });
    },

    isMock: true
  };

  function ApiAdapter(base) {
    /* Resolves with the parsed body AND the server's own clock, read off
       the response Date header. Freshness is computed against that, never
       against Date.now(): a patient whose laptop is a day out must not be
       told our calendar is stale — and, worse, must not be told a stale
       one is fresh. SPEC REQ-033 / REQ-159. */
    function req(path, opts) {
      var o = opts || {};
      var headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
      return fetch(base + path, Object.assign({}, o, {
        headers: headers,
        credentials: 'omit'
      })).then(function (r) {
        var stamp = r.headers && r.headers.get('Date');
        return r.text().then(function (body) {
          var data = null;
          try { data = body ? JSON.parse(body) : null; } catch (e) { data = null; }
          if (!r.ok) {
            var err = new Error('Booking service returned ' + r.status);
            err.status = r.status;
            err.body = data;
            throw err;
          }
          return { data: data || {}, serverNow: stamp ? new Date(stamp) : null };
        });
      });
    }
    return {
      getAvailability: function (fromDate, days, visitType) {
        var p = clinicParts(fromDate);
        var to = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
        var toStr = to.getUTCFullYear() + '-' + pad(to.getUTCMonth() + 1) + '-' + pad(to.getUTCDate());
        return req('/availability?from=' + ymd(fromDate) + '&to=' + toStr + '&type=' + visitType)
          .then(function (res) {
            var data = res.data;
            return {
              slots: (data.slots || []).map(function (s) {
                return { id: s.id, start: new Date(s.start), durationMinutes: s.durationMinutes };
              }),
              generatedAt: data.generatedAt ? new Date(data.generatedAt) : null,
              mode: data.mode || 'live',
              sellMode: data.sellMode || null,
              serverNow: res.serverNow
            };
          });
      },
      hold: function (slotId) {
        return req('/holds', { method: 'POST', body: JSON.stringify({ slotId: slotId }) })
          .then(function (res) { return res.data; });
      },
      /* The Idempotency-Key the contract has required since day one and
         this file never sent. One UUID per submission attempt, reused by
         every retry of that attempt, so a double-tap or a timeout retry
         replays the original booking instead of making a second one — and
         instead of the patient being charged $75 for missing the ghost.
         strategy/05 §2.4, SPEC REQ-153. */
      confirm: function (payload, idempotencyKey) {
        return req('/appointments', {
          method: 'POST',
          headers: { 'Idempotency-Key': idempotencyKey },
          body: JSON.stringify(payload)
        }).then(function (res) { return res.data; });
      },
      isMock: false
    };
  }

  /* ---------------------------------------------------------------
     THE SNAPSHOT — rung 3
     A signed, de-identified list of free times on the CDN. It is only
     ever treated as real availability if the signature verifies against
     the key pinned above. A tampered body, or one we cannot check,
     drops to the template rung rather than rendering as fact.
     SPEC REQ-161.
     --------------------------------------------------------------- */

  function b64urlToBytes(s) {
    var b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    var bin = window.atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* Keys sorted, no whitespace. Both ends have to agree byte for byte or
     the signature proves nothing. */
  function canonicalJson(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
    return '{' + Object.keys(v).sort().map(function (k) {
      return JSON.stringify(k) + ':' + canonicalJson(v[k]);
    }).join(',') + '}';
  }

  function verifySnapshot(doc) {
    var sig = doc && doc.signature;
    if (!sig || !sig.value || !SNAPSHOT_PUBLIC_KEY) return Promise.resolve(false);
    var subtle = window.crypto && window.crypto.subtle;
    /* No Ed25519 in this browser means we cannot check the signature.
       Unverifiable is treated exactly as failed — we drop a rung rather
       than render numbers we cannot vouch for. */
    if (!subtle || !subtle.importKey) return Promise.resolve(false);

    var body = {};
    Object.keys(doc).forEach(function (k) { if (k !== 'signature') body[k] = doc[k]; });
    var bytes = new TextEncoder().encode(canonicalJson(body));

    return subtle.digest('SHA-256', bytes).then(function (digest) {
      return subtle.importKey('raw', b64urlToBytes(SNAPSHOT_PUBLIC_KEY),
                              { name: 'Ed25519' }, false, ['verify'])
        .then(function (key) {
          return subtle.verify('Ed25519', key, b64urlToBytes(sig.value), new Uint8Array(digest));
        });
    }).catch(function () { return false; });
  }

  function readSnapshot() {
    if (!SNAPSHOT_URL) return Promise.reject(new Error('no snapshot configured'));
    return fetch(SNAPSHOT_URL, { credentials: 'omit' }).then(function (r) {
      if (!r.ok) throw new Error('snapshot ' + r.status);
      var stamp = r.headers && r.headers.get('Date');
      return r.json().then(function (doc) {
        return verifySnapshot(doc).then(function (ok) {
          if (!ok) throw new Error('snapshot signature did not verify');
          return { doc: doc, serverNow: stamp ? new Date(stamp) : null };
        });
      });
    });
  }

  /* ---------------------------------------------------------------
     REQUEST MODE — rung 4
     Candidate times drawn from the opening-hours table. These are not
     inventory, and nothing on the page calls them available; they are
     the times worth asking for. The alternative is a blank calendar,
     which tells the patient nothing and sends them elsewhere.
     SPEC REQ-100 / REQ-102.
     --------------------------------------------------------------- */
  function templateCandidates(visitType, hours, days, notBefore) {
    var minutes = VISIT_TYPES[visitType].minutes;
    var out = [];
    var base = clinicParts(new Date());
    var floor = notBefore ? notBefore.getTime() : Date.now();

    for (var i = 0; i < days; i++) {
      var day = new Date(Date.UTC(base.year, base.month - 1, base.day + i));
      var dow = day.getUTCDay();
      var open = hours[String(dow)] || hours[dow];
      if (!open) continue;
      var y = day.getUTCFullYear(), mo = day.getUTCMonth(), dd = day.getUTCDate();
      var cursor = clinicInstant(y, mo, dd, +open[0].split(':')[0], +open[0].split(':')[1]).getTime();
      var close = clinicInstant(y, mo, dd, +open[1].split(':')[0], +open[1].split(':')[1]).getTime();
      while (cursor + minutes * 60000 <= close) {
        /* Never offer a time the desk cannot have answered by. Taking a
           request for Wednesday 10:15 when nobody reads the queue until
           10:30 is a promise broken before it is made. SPEC REQ-107. */
        if (cursor >= floor) {
          var at = new Date(cursor);
          out.push({ id: 'req|' + ymd(at) + 'T' + hhmm(at) + '|' + visitType,
                     start: at, durationMinutes: minutes });
        }
        cursor += minutes * 60000;
      }
    }
    return out;
  }

  /* When the desk will next have looked at the queue. Built from the
     hours table, so a Monday-evening request across the Tuesday closure
     promises Wednesday — not "shortly", and not a day we are shut.
     SPEC REQ-105. */
  function promiseBy(from, hours) {
    var tbl = hours || HOURS;
    var p = clinicParts(from);
    for (var i = 0; i < 14; i++) {
      var day = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
      var dow = day.getUTCDay();
      var open = tbl[String(dow)] || tbl[dow];
      if (!open) continue;
      var y = day.getUTCFullYear(), mo = day.getUTCMonth(), dd = day.getUTCDate();
      var opens = clinicInstant(y, mo, dd, +open[0].split(':')[0], +open[0].split(':')[1]).getTime();
      var closes = clinicInstant(y, mo, dd, +open[1].split(':')[0], +open[1].split(':')[1]).getTime();
      var answerBy = Math.max(opens, from.getTime()) + DESK_RESPONSE_MINUTES * 60000;
      if (answerBy <= closes) return new Date(answerBy);
    }
    return null;
  }

  /* ---------------------------------------------------------------
     RESILIENT ADAPTER
     Wraps whichever adapter is configured and walks the ladder. It
     reports the rung it landed on so the page can be honest about it;
     nothing above this needs to know how the times arrived. The mock
     and the API adapter are untouched by it — SPEC REQ-160.
     --------------------------------------------------------------- */
  function ResilientAdapter(inner) {
    var last = { rung: 1, generatedAt: null, serverNow: null, sellMode: 'FIRM', hours: HOURS };

    /* Two different questions, and conflating them was a bug worth naming.
       'reachable' is about the network: can we talk to the booking service
       at all? It decides WHERE a submission goes. 'firm' is about policy:
       is the service currently willing to promise a chair? It decides what
       the page SAYS. A healthy service that is only taking requests today
       still gets the submission — sending that to the failover queue would
       route round a system that is working perfectly well. */
    function reachable() { return last.rung <= 2; }
    function firm() { return reachable() && last.sellMode === 'FIRM'; }

    function templateResult(visitType, hours, generatedAt, serverNow, sellMode) {
      var now = serverNow || new Date();
      return {
        slots: templateCandidates(visitType, hours, DAYS_AHEAD, promiseBy(now, hours)),
        rung: 4, generatedAt: generatedAt, serverNow: serverNow,
        sellMode: sellMode || 'REQUEST', hours: hours
      };
    }

    function fromSnapshot(visitType) {
      return readSnapshot().then(function (res) {
        var doc = res.doc;
        var generatedAt = doc.generatedAt ? new Date(doc.generatedAt) : null;
        var now = res.serverNow || new Date();
        var ageHours = generatedAt ? (now.getTime() - generatedAt.getTime()) / 3600000 : Infinity;
        var hours = doc.hours || HOURS;

        /* The client decides for itself whether this is too old. A body
           served from a stale-if-error cache can still claim mode:"live",
           and believing it is how a day-old calendar starts selling
           appointments nobody can honour. SPEC REQ-104. */
        if (ageHours > SNAPSHOT_MAX_AGE_HOURS) {
          return templateResult(visitType, hours, generatedAt, res.serverNow, 'REQUEST');
        }

        return {
          slots: ((doc.slots || {})[visitType] || []).map(function (s) {
            return { id: s.id, start: new Date(s.start), durationMinutes: s.durationMinutes };
          }),
          rung: 3, generatedAt: generatedAt, serverNow: res.serverNow,
          /* Rung 3 means the API is unreachable, so nothing can confirm.
             Whatever the snapshot claims, this is request mode. */
          sellMode: 'REQUEST', hours: hours
        };
      }).catch(function () {
        return templateResult(visitType, HOURS, null, null, 'REQUEST');
      });
    }

    return {
      isMock: inner.isMock,
      state: function () { return last; },
      firm: firm,
      promiseBy: function (from) { return promiseBy(from, last.hours); },

      getAvailability: function (fromDate, days, visitType) {
        return inner.getAvailability(fromDate, days, visitType).then(function (res) {
          last = {
            rung: res.mode === 'cached' ? 2 : 1,
            generatedAt: res.generatedAt || null,
            serverNow: res.serverNow || null,
            /* An absent sellMode means we cannot tell, so we take the
               cautious reading. Selling a firm confirmation on a guess is
               the single failure this ladder exists to prevent. The mock
               is exempt: it has no server to be uncertain about. */
            sellMode: res.sellMode || (inner.isMock ? 'FIRM' : 'REQUEST'),
            hours: HOURS
          };
          /* A body old enough to be doubtful is doubtful whatever it says
             about itself. */
          if (last.generatedAt && last.serverNow &&
              (last.serverNow - last.generatedAt) / 3600000 > SNAPSHOT_MAX_AGE_HOURS) {
            last.rung = 4;
            last.sellMode = 'REQUEST';
          }
          return res.slots;
        }).catch(function (err) {
          if (window.console) console.warn('Availability unavailable; dropping a rung.', err);
          return fromSnapshot(visitType).then(function (res) {
            last = res;
            return res.slots;
          });
        });
      },

      hold: function (slotId) {
        /* Off the API there is no inventory to hold against, and claiming
           a hold we cannot place would be the lie. While the service is
           reachable, let it decide — even when it is only taking requests,
           it is the one that knows whether the minutes are still there. */
        if (!reachable()) return Promise.resolve({ holdId: null });
        return inner.hold(slotId);
      },

      confirm: function (payload, idempotencyKey) {
        function asRequest(reason) {
          if (!REQUEST_MODE_URL) return Promise.reject(reason);
          return fetch(REQUEST_MODE_URL, {
            method: 'POST', credentials: 'omit',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
            body: JSON.stringify(payload)
          }).then(function (r) {
            if (!r.ok) throw new Error('request endpoint returned ' + r.status);
            return r.json();
          }).then(function (data) {
            return {
              confirmationId: data.confirmationId,
              status: 'received',
              confirmBy: data.confirmBy || null
            };
          });
        }

        /* Only an unreachable service gets routed round. */
        if (!reachable()) return asRequest(new Error('booking service unreachable'));

        return inner.confirm(payload, idempotencyKey).catch(function (err) {
          /* A 409 is not a transport failure — the slot really has gone.
             Failing over would only queue a request for a chair somebody
             else is already sitting in. */
          if (err && err.status === 409) throw err;
          return asRequest(err);
        }).then(function (res) {
          /* A service predating the ladder sends no status at all. Treat
             that as confirmed, exactly as this file always did. */
          if (res && !res.status) res.status = 'confirmed';
          return res;
        });
      }
    };
  }

  var adapter = ResilientAdapter(BOOKING_API_BASE ? ApiAdapter(BOOKING_API_BASE) : MockAdapter);

  /* ---------------------------------------------------------------
     STATE + HELPERS
     --------------------------------------------------------------- */
  var state = {
    visitType: 'new', slots: [], byDay: {}, days: [], activeDay: null,
    chosen: null, hold: null, renderedAt: 0, idempotencyKey: null
  };

  function fmt(opts) {
    return new Intl.DateTimeFormat('en-CA', Object.assign({ timeZone: CLINIC_TZ }, opts));
  }

  var fmtTime = fmt({ hour: 'numeric', minute: '2-digit', hour12: true });
  var fmtDayShort = fmt({ weekday: 'short' });
  var fmtDayNum = fmt({ day: 'numeric' });
  var fmtMonth = fmt({ month: 'short' });
  var fmtDay = fmt({ weekday: 'long', day: 'numeric', month: 'long' });
  var fmtFull = fmt({ weekday: 'long', day: 'numeric', month: 'long',
                      hour: 'numeric', minute: '2-digit', hour12: true });
  var fmtWhen = fmt({ weekday: 'long', hour: 'numeric', minute: '2-digit', hour12: true });

  function $(sel) { return root.querySelector(sel); }
  function $$(sel) { return Array.prototype.slice.call(root.querySelectorAll(sel)); }

  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    if (window.crypto && window.crypto.getRandomValues) {
      var b = new Uint8Array(16);
      window.crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      var h = Array.prototype.map.call(b, function (x) {
        return ('0' + x.toString(16)).slice(-2);
      }).join('');
      return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' +
             h.slice(16, 20) + '-' + h.slice(20);
    }
    return 'k-' + Date.now().toString(16) + '-' + Math.random().toString(16).slice(2, 10);
  }

  /* The stepper and the page head sit ABOVE #booking, so they must be
     queried from the document rather than the widget root. */
  var STEP_SAID = {
    1: 'Step 1 of 3. Choose a time.',
    2: 'Step 2 of 3. Your details.',
    3: 'Step 3 of 3. Finished.'
  };

  function setStep(n) {
    $$('[data-panel]').forEach(function (p) {
      p.hidden = Number(p.getAttribute('data-panel')) !== n;
    });
    Array.prototype.forEach.call(document.querySelectorAll('.step-pill'), function (p) {
      var i = Number(p.getAttribute('data-step'));
      p.classList.toggle('is-current', i === n);
      p.classList.toggle('is-done', i < n);
      if (i === n) { p.setAttribute('aria-current', 'step'); } else { p.removeAttribute('aria-current'); }
    });
    /* The pills change colour, which tells a sighted patient where they
       are and a screen-reader user nothing. Say it out loud. */
    var say = document.getElementById('step-announce');
    if (say) say.textContent = STEP_SAID[n] || '';
    var head = document.querySelector('.booking-head');
    if (head && n > 1) head.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  /* ---------------------------------------------------------------
     STEP 1 — pick a time
     --------------------------------------------------------------- */

  /* The honest header above the calendar. It can say three things:
     nothing at all, because the times are live; when the times were last
     known good; or that these are times to ask for and a person will
     come back. SPEC REQ-099 / REQ-100 / REQ-159. */
  function renderFreshness() {
    var badge = $('#freshness-badge');
    var notice = $('#request-notice');
    if (!badge || !notice) return;
    var s = adapter.state();

    badge.hidden = true;
    notice.hidden = true;

    /* Times end in "a.m." / "p.m.", so nothing may follow them with a full
       stop of its own — an em dash or a trailing clause keeps the copy
       from reading "9:30 a.m..". */
    if (s.rung >= 3 && s.generatedAt) {
      badge.textContent = 'Times shown as of ' +
        withTz(fmtWhen.format(s.generatedAt), s.generatedAt) +
        ' — one or two may have gone since.';
      badge.hidden = false;
    }

    if (!adapter.firm()) {
      var by = adapter.promiseBy(s.serverNow || new Date());
      notice.innerHTML = '<p><strong>These are times to ask for, not times we can hold for you ' +
        'right now.</strong> Choose one and a person at the practice checks the book and comes ' +
        'back to you' +
        (by ? ' by <strong>' + withTz(fmtWhen.format(by), by) + '</strong> at the latest' : '') +
        '. If you would rather not wait, call <a href="tel:' + PHONE_TEL + '">' +
        PHONE_DISPLAY + '</a>.</p>';
      notice.hidden = false;
    }
  }

  function loadAvailability() {
    var grid = $('#slot-grid');
    var strip = $('#date-strip');
    grid.setAttribute('aria-busy', 'true');
    grid.innerHTML = '<p class="muted small">Finding available times…</p>';
    strip.innerHTML = '';

    adapter.getAvailability(new Date(), DAYS_AHEAD, state.visitType).then(function (slots) {
      state.slots = slots;
      state.byDay = {};
      state.days = [];
      slots.forEach(function (s) {
        var k = ymd(s.start);
        if (!state.byDay[k]) { state.byDay[k] = []; state.days.push(k); }
        state.byDay[k].push(s);
      });
      state.activeDay = state.days[0] || null;
      renderFreshness();
      renderDays();
      renderSlots();
      resetSubmit();
      grid.setAttribute('aria-busy', 'false');
    }).catch(function (err) {
      /* Rung 5. Everything is down, and the only honest answer is a person. */
      grid.setAttribute('aria-busy', 'false');
      grid.innerHTML = '<div class="callout is-alert"><p><strong>We could not load the calendar.</strong> ' +
        'Please call <a href="tel:' + PHONE_TEL + '">' + PHONE_DISPLAY +
        '</a> and we will book you in.</p></div>';
      if (window.console) console.error(err);
    });
  }

  function renderDays() {
    var strip = $('#date-strip');
    strip.innerHTML = '';
    if (!state.days.length) {
      strip.innerHTML = '<p class="muted small">No times available in the next three weeks. ' +
        'Please call <a href="tel:' + PHONE_TEL + '">' + PHONE_DISPLAY + '</a>.</p>';
      return;
    }
    state.days.forEach(function (key) {
      var d = state.byDay[key][0].start;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'date-chip' + (key === state.activeDay ? ' is-active' : '');
      b.setAttribute('data-day', key);
      b.setAttribute('aria-pressed', String(key === state.activeDay));
      /* Without this a screen reader hears "SAT 8 Aug 2" as four fragments. */
      b.setAttribute('aria-label', fmtDay.format(d) + ' — ' +
        state.byDay[key].length + ' times available');
      b.innerHTML = '<span class="dc-dow">' + fmtDayShort.format(d) + '</span>' +
                    '<span class="dc-num">' + fmtDayNum.format(d) + '</span>' +
                    '<span class="dc-mon">' + fmtMonth.format(d) + '</span>' +
                    '<span class="dc-count">' + state.byDay[key].length + '</span>';
      b.addEventListener('click', function () {
        state.activeDay = key;
        renderDays();
        renderSlots();
      });
      strip.appendChild(b);
    });
  }

  function renderSlots() {
    var grid = $('#slot-grid');
    grid.innerHTML = '';
    if (!state.activeDay) return;

    var list = state.byDay[state.activeDay];
    var heading = document.createElement('p');
    heading.className = 'slot-heading';
    /* One label for the whole grid rather than twenty. Every button also
       carries it in its aria-label, where it is read at the moment of
       choosing. */
    heading.textContent = fmtDay.format(list[0].start) + ' — ' + list.length + ' times, ' +
      VISIT_TYPES[state.visitType].minutes + ' minutes each' +
      (offsetDiffers(list[0].start) ? ' · shown in Toronto time' : '');
    grid.appendChild(heading);

    var wrap = document.createElement('div');
    wrap.className = 'slots';
    list.forEach(function (s) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'slot';
      b.textContent = fmtTime.format(s.start);
      b.setAttribute('aria-label', (adapter.firm() ? 'Book ' : 'Ask for ') +
        withTz(fmtFull.format(s.start), s.start));
      b.addEventListener('click', function () { chooseSlot(s); });
      wrap.appendChild(b);
    });
    grid.appendChild(wrap);
  }

  /* Returning to step 2 after a failed or abandoned attempt must not
     inherit the previous submit state. */
  function resetSubmit() {
    var btn = $('#confirm-btn');
    btn.disabled = false;
    btn.textContent = adapter.firm() ? 'Confirm this appointment' : 'Send this request';
    $('#booking-status').hidden = true;
    var rec = $('#booking-recover');
    if (rec) { rec.hidden = true; rec.innerHTML = ''; }
  }

  function chooseSlot(slot) {
    state.chosen = slot;
    /* A different time is a different booking, so it gets its own key. */
    state.idempotencyKey = null;
    resetSubmit();
    $('#chosen-when').textContent = withTz(fmtFull.format(slot.start), slot.start);
    var vt = VISIT_TYPES[state.visitType];
    $('#chosen-type').textContent = vt.label + ' · ' + vt.minutes +
      ' minutes · ' + vt.price;
    $('#f-isnew').value = state.visitType;

    /* The minimum-time-to-submit clock starts when the patient can first
       see the form, not when the page loaded. */
    state.renderedAt = Date.now();
    var stamp = $('#f-rendered');
    if (stamp) stamp.value = String(state.renderedAt);

    adapter.hold(slot.id).then(function (h) { state.hold = h; })
      .catch(function () { state.hold = { holdId: null }; });

    setStep(2);
    window.setTimeout(function () { var n = $('#f-name'); if (n) n.focus(); }, 320);
  }

  /* ---------------------------------------------------------------
     STEP 2 — details + consent
     --------------------------------------------------------------- */
  function wireForm() {
    var form = $('#booking-details');
    var status = $('#booking-status');
    var recover = $('#booking-recover');
    var consentText = $('#consent-text');

    $('#change-slot').addEventListener('click', function (e) {
      e.preventDefault();
      state.chosen = null;
      setStep(1);
    });

    /* Editing anything makes this a different booking, so the old key
       must not follow it — the server would read the changed body as a
       replay of the first one and refuse it. Retries of an UNCHANGED
       form keep their key, which is precisely what makes a double-tap
       harmless. */
    function freshKeyNextTime() { state.idempotencyKey = null; }
    form.addEventListener('input', freshKeyNextTime);
    form.addEventListener('change', freshKeyNextTime);

    function offerAlternatives(alternatives) {
      if (!recover) return;
      var slots = (alternatives || []).map(function (s) {
        return { id: s.id, start: new Date(s.start), durationMinutes: s.durationMinutes };
      }).filter(function (s) { return !isNaN(s.start.getTime()); });

      if (!slots.length) { recover.hidden = true; return; }

      recover.innerHTML = '';
      var p = document.createElement('p');
      p.innerHTML = '<strong>The nearest other times we have:</strong>';
      recover.appendChild(p);

      var wrap = document.createElement('div');
      wrap.className = 'slots mt-2';
      slots.slice(0, 4).forEach(function (s) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'slot';
        b.textContent = fmtTime.format(s.start);
        b.setAttribute('aria-label', 'Take ' + withTz(fmtFull.format(s.start), s.start) + ' instead');
        b.addEventListener('click', function () { chooseSlot(s); });
        wrap.appendChild(b);
      });
      recover.appendChild(wrap);

      var day = document.createElement('p');
      day.className = 'small muted mt-2';
      day.textContent = withTz(fmtDay.format(slots[0].start), slots[0].start) +
        '. Or go back and choose from the whole calendar.';
      recover.appendChild(day);
      recover.hidden = false;
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!form.reportValidity()) return;

      var btn = $('#confirm-btn');
      var firm = adapter.firm();
      btn.disabled = true;
      btn.textContent = firm ? 'Confirming…' : 'Sending your request…';
      status.hidden = true;
      if (recover) { recover.hidden = true; recover.innerHTML = ''; }

      /* One key per attempt, minted here and kept until this booking
         either succeeds or changes. Every retry inside the attempt —
         ours or the patient's — carries the same one. */
      if (!state.idempotencyKey) state.idempotencyKey = uuid();
      var idem = state.idempotencyKey;

      var acceptedAt = new Date().toISOString();
      var honeypot = $('#f-company');

      /* Minimum necessary only (PHIPA). No reason for visit, no health
         history, no insurance, no date of birth — those are collected in
         the clinic on secure systems. */
      var payload = {
        holdId: state.hold ? state.hold.holdId : null,
        slotId: state.chosen.id,
        patient: {
          name: $('#f-name').value.trim(),
          phone: $('#f-phone').value.trim(),
          email: $('#f-email').value.trim(),
          language: $('#f-language').value,
          isNewPatient: state.visitType === 'new'
        },
        consent: {
          shortNoticeFee: NO_SHOW_FEE,
          noticeHours: NOTICE_HOURS,
          acceptedAt: acceptedAt,
          /* The exact sentence this patient read, taken from the page
             rather than retyped here so the two can never drift. If the
             wording changes next year, their record still evidences what
             they agreed to — which is what makes the fee defensible at
             all. strategy/05 §4. */
          policyText: consentText ? consentText.textContent.replace(/\s+/g, ' ').trim() : undefined,
          policyVersion: CONSENT_POLICY_VERSION
        },
        marketingOptIn: $('#f-news').checked,
        /* The junk filter. 'hp' is the honeypot: a real patient never
           sees the field, so anything in it came from a script.
           'elapsedMs' is how long the form was actually on screen.
           strategy/05 §2.4. */
        hp: honeypot ? honeypot.value : '',
        elapsedMs: 0
      };

      if (payload.marketingOptIn) {
        /* Provenance, not just a boolean: an ESP needs to be able to show
           what this person was asked and when. */
        var optIn = $('#f-news-text');
        payload.marketingConsent = {
          optInText: optIn ? optIn.textContent.replace(/\s+/g, ' ').trim() : '',
          acceptedAt: acceptedAt,
          channel: 'web',
          policyVersion: CONSENT_POLICY_VERSION
        };
      }

      /* A patient using autofill can legitimately beat the three-second
         floor the server enforces. Rather than let them be rejected for
         being quick, wait out the remainder quietly and send an honest
         number. A script that ignores this page's JavaScript gets no such
         courtesy. */
      var elapsed = Date.now() - (state.renderedAt || Date.now());

      window.setTimeout(function () {
        payload.elapsedMs = Date.now() - (state.renderedAt || Date.now());

        adapter.confirm(payload, idem).then(function (res) {
          if (res && res.redirectUrl) { window.location.href = res.redirectUrl; return; }

          var received = res && res.status === 'received';
          state.idempotencyKey = null;

          $('#confirmed-when').textContent = withTz(fmtFull.format(state.chosen.start), state.chosen.start);
          var cvt = VISIT_TYPES[state.visitType];
          $('#confirmed-what').textContent = cvt.label + ' — ' + cvt.price;
          $('#confirmed-ref').textContent = (res && res.confirmationId) || '—';
          $('#confirmed-email').textContent = payload.patient.email;
          var recvEmail = $('#received-email');
          if (recvEmail) recvEmail.textContent = payload.patient.email;

          var eyebrow = $('#confirmed-eyebrow');
          var recvBox = $('#received-notice');
          var confirmedLine = $('#confirmed-line');
          var receivedLine = $('#received-line');
          var ics = $('#ics-link');

          if (received) {
            /* Say what actually happened. This is a request a person has
               to look at, and the patient is owed a time by which they
               will hear — not the word "shortly". SPEC REQ-105 / REQ-158. */
            var by = (res && res.confirmBy) || (function (d) {
              return d ? withTz(fmtWhen.format(d), d) : null;
            })(adapter.promiseBy(new Date()));

            if (eyebrow) eyebrow.textContent = 'We have your request';
            if (recvBox) {
              recvBox.innerHTML = '<p><strong>This time is not held yet.</strong> Someone at the ' +
                'practice checks the book and confirms it' +
                (by ? ' by <strong>' + by + '</strong> at the latest' : '') +
                '. You will hear from us either way, and if the time has gone we will offer you ' +
                'the nearest one.</p>' +
                '<p>If you would rather settle it now, call <a href="tel:' + PHONE_TEL + '">' +
                PHONE_DISPLAY + '</a>.</p>';
              recvBox.hidden = false;
            }
            if (confirmedLine) confirmedLine.hidden = true;
            if (receivedLine) receivedLine.hidden = false;
            /* Nothing to put in a calendar until a person has confirmed it. */
            if (ics) ics.hidden = true;
          } else {
            if (eyebrow) eyebrow.textContent = 'You are booked';
            if (recvBox) recvBox.hidden = true;
            if (confirmedLine) confirmedLine.hidden = false;
            if (receivedLine) receivedLine.hidden = true;
            if (ics) ics.hidden = false;
          }

          /* Add-to-calendar. Generated entirely in the browser as a data URI —
             no network request, and deliberately no patient name inside the
             file, so nothing personal leaves the page. */
          if (ics && !received) {
            var toStamp = function (d) {
              return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
            };
            var end = new Date(state.chosen.start.getTime() +
                               state.chosen.durationMinutes * 60000);
            ics.href = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(
              'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' +
              'PRODID:-//The Dental Hauz//Booking//EN\r\nBEGIN:VEVENT\r\n' +
              'UID:' + ((res && res.confirmationId) || 'dh') + '@thedentalhauz.com\r\n' +
              'DTSTAMP:' + toStamp(new Date()) + '\r\n' +
              'DTSTART:' + toStamp(state.chosen.start) + '\r\n' +
              'DTEND:' + toStamp(end) + '\r\n' +
              'SUMMARY:Dental appointment — The Dental Hauz\r\n' +
              'LOCATION:8321 Kennedy Road Unit 22\\, Markham ON L3R 5N4\r\n' +
              'DESCRIPTION:Change or cancel free up to ' + NOTICE_HOURS +
              ' hours before: ' + PHONE_DISPLAY + '\r\n' +
              'END:VEVENT\r\nEND:VCALENDAR');
          }
          /* The first-visit panel promises a secure intake link by email.
             That link is only sent once the appointment is real, so do not
             promise it while the booking is still a request. */
          $('#new-patient-next').hidden = state.visitType !== 'new' || received;
          $('#returning-next').hidden = state.visitType !== 'returning' || received;
          $('#secondop-next').hidden = state.visitType !== 'secondop';
          setStep(3);

          /* Conversion hook. Carries no personal data — a tag manager can
             listen for this without ever touching a form value. */
          document.dispatchEvent(new CustomEvent('dentalhauz:booking-confirmed'));
        }).catch(function (err) {
          btn.disabled = false;
          btn.textContent = firm ? 'Confirm this appointment' : 'Send this request';
          status.hidden = false;

          if (err && err.status === 409) {
            /* Somebody took it while they were typing. The server sends
               the nearest other times for exactly this moment; offering
               them is a two-second recovery where the phone number is a
               five-minute one. strategy/05 §2, SPEC REQ-162. */
            var alts = err.body && err.body.alternatives;
            status.textContent = 'That time went while you were filling this in — it happens. ' +
              (alts && alts.length
                ? 'Here are the nearest others.'
                : 'Please choose another time, or call ' + PHONE_DISPLAY + '.');
            offerAlternatives(alts);
            /* A different time is a different booking. */
            state.idempotencyKey = null;
          } else {
            status.textContent = 'We could not ' + (firm ? 'confirm' : 'send') +
              ' that automatically. Please call ' + PHONE_DISPLAY +
              ' and we will book it for you.';
          }
          status.focus();
          if (window.console) console.error(err);
        });
      }, Math.max(0, MIN_SUBMIT_MS - elapsed));
    });
  }

  /* ---------------------------------------------------------------
     INIT
     --------------------------------------------------------------- */
  $$('.seg-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      var t = b.getAttribute('data-type');
      if (t === 'emergency') {
        $$('.seg-btn').forEach(function (x) {
          x.classList.toggle('is-active', x === b);
          x.setAttribute('aria-pressed', String(x === b));
        });
        $('#emergency-notice').hidden = false;
        $('#picker').hidden = true;
        return;
      }
      $('#emergency-notice').hidden = true;
      $('#picker').hidden = false;
      state.visitType = t;
      $$('.seg-btn').forEach(function (x) {
        x.classList.toggle('is-active', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      });
      loadAvailability();
    });
  });

  if (adapter.isMock) {
    /* Lives above #booking in the page head, so query the document,
       not the widget root. */
    var banner = document.getElementById('mock-banner');
    if (banner) banner.hidden = false;
  }

  /* Pre-select a visit type from ?type= (e.g. the second-opinion page's
     CTA links book.html?type=secondop). A type name is not personal data;
     nothing else is ever read from the URL, and nothing personal is ever
     written to it. */
  var wanted = new URLSearchParams(window.location.search).get('type');
  if (wanted && VISIT_TYPES[wanted] && wanted !== state.visitType) {
    state.visitType = wanted;
    $$('.seg-btn').forEach(function (x) {
      var on = x.getAttribute('data-type') === wanted;
      x.classList.toggle('is-active', on);
      x.setAttribute('aria-pressed', String(on));
    });
  }

  wireForm();
  loadAvailability();
})();
