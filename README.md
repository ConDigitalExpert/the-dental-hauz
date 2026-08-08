# The Dental Hauz — website

Static site for The Dental Hauz, a general dental practice at 8321 Kennedy Road,
Unit 22, Markham, Ontario. Eighteen pages, no framework, no third-party requests.

**Live:** https://condigitalexpert.github.io/the-dental-hauz/

## Fees are withheld on purpose

The fee menu ships with its **structure and no numbers**. In Ontario a fee a dentist
publishes becomes the most that dentist may charge *any* patient for that treatment —
insured or not, whether or not they saw the page. The draft figures have not been
signed off by the dentist-owner, so publishing them would create a binding commitment
nobody has agreed to.

Two things are deliberately still shown, because neither is a draft treatment price:
the **"No charge"** rows, and the **short-notice fee** the booking flow discloses and
takes consent on.

To publish the fees, set one flag in the generator (`FEES_CONFIRMED = True` in
`_build/fees.py`) and rebuild. The menu, the home teaser, the Chinese menu, the
booking flow copy and the schema.org offer catalogue all follow from it.

## What is in here

This repository is the **built output** — what the web server serves. The pages are
generated from a Python source tree kept separately; edit the generator, not the HTML
in here, or the next build will overwrite your changes.

```
index.html …          18 pages, including a Chinese-language page (zh.html)
assets/bundle.css     tokens + self-hosted fonts + styles, concatenated
assets/main.js        mobile nav, scroll reveals
assets/booking.js     self-service appointment booking
assets/fonts/         Marcellus + Figtree, WOFF2, self-hosted
assets/img/           photography and textures, WebP
robots.txt, sitemap.xml
_headers, _redirects  Netlify / Cloudflare Pages config (see below)
```

## Notes for whoever deploys this next

- **Fonts are self-hosted deliberately.** The Google Fonts CDN discloses visitor IP
  addresses to a third party, an unforced privacy problem on a health-services site.
  Do not swap them for a CDN link.
- **`_headers` carries a strict Content-Security-Policy** and HSTS. GitHub Pages
  ignores it; Netlify and Cloudflare Pages apply it. On a host that cannot set headers
  the site still works, but ships without CSP.
- **`_redirects` 301s the previous site's URLs.** Same story — ignored by GitHub Pages.
- **Canonical URLs point at `https://thedentalhauz.com`**, intentionally: a preview
  deployment should not compete with the production domain in search.
- **Booking runs against a mock calendar.** `assets/booking.js` generates realistic
  availability from the opening hours, so the flow is fully clickable. Set
  `BOOKING_API_BASE` to go live.
- **The Chinese page has not had its native-speaker review yet.** It discloses that
  nobody in the practice speaks Cantonese or Mandarin; a mistranslated limitation
  reads as evasion.

## Opening hours

Monday, Wednesday, Friday 10:00–18:00 · **Saturday 09:00–18:00** · closed Tuesday,
Thursday and Sunday. Verified against the Google Business Profile. These live in one
place in the generator and flow to the hours tables, the Chinese page, the booking
calendar and the schema.org data.
