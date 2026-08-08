/* The Dental Hauz — site behaviour.
   Deliberately small and dependency-free. No trackers here; any
   analytics must be added behind consent and must never receive
   form values. See strategy/00-compliance-guardrails.md §6. */

(function () {
  'use strict';

  /* --- mobile nav ---------------------------------------- */
  var burger = document.querySelector('.burger');
  var mnav = document.getElementById('mobile-nav');
  if (burger && mnav) {
    burger.addEventListener('click', function () {
      var open = burger.getAttribute('aria-expanded') === 'true';
      burger.setAttribute('aria-expanded', String(!open));
      mnav.classList.toggle('is-open', !open);
    });
    mnav.addEventListener('click', function (e) {
      if (e.target.tagName === 'A') {
        burger.setAttribute('aria-expanded', 'false');
        mnav.classList.remove('is-open');
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && mnav.classList.contains('is-open')) {
        burger.setAttribute('aria-expanded', 'false');
        mnav.classList.remove('is-open');
        burger.focus();
      }
    });
  }

  /* --- reveal on scroll ----------------------------------- */
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var targets = document.querySelectorAll('.reveal');
  if (reduce || !('IntersectionObserver' in window)) {
    targets.forEach(function (el) { el.classList.add('is-in'); });
  } else {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) { en.target.classList.add('is-in'); io.unobserve(en.target); }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.06 });
    targets.forEach(function (el) { io.observe(el); });

    /* Safety net. If the observer has not fired — a hidden tab, a
       throttled renderer, a browser quirk — show everything anyway.
       Content must never stay invisible because an animation failed. */
    window.setTimeout(function () {
      targets.forEach(function (el) { el.classList.add('is-in'); });
    }, 1600);
  }

  /* --- year ----------------------------------------------- */
  var y = document.querySelectorAll('[data-year]');
  y.forEach(function (el) { el.textContent = String(new Date().getFullYear()); });

  /* Appointments are handled by assets/booking.js on book.html.
     There is deliberately no second booking form anywhere else — two
     competing paths split conversion and confuse patients. */
})();
