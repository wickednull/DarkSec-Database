/* DARKSEC NIGHTWATCH // site interactions. Vanilla JS, no dependencies. */
(() => {
  "use strict";

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ------------------------------------------------------------ boot lines */
  const bootLines = Array.from(document.querySelectorAll(".boot-line"));
  if (bootLines.length && !reduceMotion) {
    bootLines.forEach((line, i) => {
      window.setTimeout(() => {
        line.textContent = line.dataset.line || "";
        line.classList.add("typed");
      }, 100 + i * 180);
    });
  }

  /* ------------------------------------------------------------- typewriter */
  const typedEl = document.getElementById("typed");
  if (typedEl) {
    const phrases = [
      "WORKS WHEN THE GRID DOESN'T.",
      "NO CLOUD. NO TELEMETRY.",
      "ONE DATABASE. YOUR DATA.",
      "RADIO, MAPS, MEDICINE, INTEL.",
      "READY ON 127.0.0.1.",
    ];
    if (reduceMotion) {
      typedEl.textContent = phrases[0];
    } else {
      let phrase = 0;
      let pos = 0;
      let deleting = false;
      const tick = () => {
        const text = phrases[phrase];
        typedEl.textContent = text.slice(0, pos);
        if (!deleting) {
          pos += 1;
          if (pos > text.length) {
            deleting = true;
            window.setTimeout(tick, 2100);
            return;
          }
        } else {
          pos -= 1;
          if (pos === 0) {
            deleting = false;
            phrase = (phrase + 1) % phrases.length;
          }
        }
        window.setTimeout(tick, deleting ? 22 : 40);
      };
      tick();
    }
  }

  /* ------------------------------------------------------------------ radar */
  const canvas = document.getElementById("radar");
  if (canvas && canvas.getContext) {
    const ctx = canvas.getContext("2d");
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = 480;
    const H = 340;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.scale(dpr, dpr);

    const cx = W / 2;
    const cy = H / 2 + 4;
    const R = Math.min(W, H) / 2 - 26;
    const TAU = Math.PI * 2;
    const blips = Array.from({ length: 15 }, (_, i) => ({
      a: (i * 0.71 + 0.4) % TAU,
      r: 24 + ((i * 53) % Math.max(20, R - 34)),
      w: i % 4 === 0 ? 2.4 : 1.5,
    }));

    const draw = (angle) => {
      ctx.clearRect(0, 0, W, H);

      // range rings
      ctx.lineWidth = 1;
      for (let ring = 1; ring <= 3; ring++) {
        ctx.beginPath();
        ctx.arc(cx, cy, (R / 3) * ring, 0, TAU);
        ctx.strokeStyle = ring === 3 ? "rgba(93,255,143,.20)" : "rgba(93,255,143,.10)";
        ctx.stroke();
      }
      // crosshair
      ctx.strokeStyle = "rgba(93,255,143,.12)";
      ctx.beginPath();
      ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
      ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
      ctx.stroke();
      // bearing ticks
      for (let d = 0; d < 360; d += 30) {
        const a = (d * Math.PI) / 180;
        const len = d % 90 === 0 ? 8 : 4;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * (R - len), cy + Math.sin(a) * (R - len));
        ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
        ctx.strokeStyle = "rgba(93,255,143,.28)";
        ctx.stroke();
      }

      // sweep trail
      const trail = 40;
      for (let i = 0; i < trail; i++) {
        const a0 = angle - i * 0.032;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, R, a0 - 0.034, a0);
        ctx.closePath();
        ctx.fillStyle = `rgba(93,255,143,${0.085 * (1 - i / trail)})`;
        ctx.fill();
      }
      // sweep line
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(angle) * R, cy + Math.sin(angle) * R);
      ctx.strokeStyle = "rgba(93,255,143,.75)";
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // blips fade behind the sweep
      for (const b of blips) {
        const diff = ((angle - b.a) % TAU + TAU) % TAU;
        const alpha = Math.max(0, 1 - diff / (TAU * 0.55));
        if (alpha < 0.03) continue;
        const x = cx + Math.cos(b.a) * b.r;
        const y = cy + Math.sin(b.a) * b.r;
        ctx.beginPath();
        ctx.arc(x, y, b.w, 0, TAU);
        ctx.fillStyle = `rgba(93,255,143,${alpha * 0.9})`;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(x, y, b.w + 4, 0, TAU);
        ctx.strokeStyle = `rgba(93,255,143,${alpha * 0.25})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      // center reticle
      ctx.beginPath();
      ctx.arc(cx, cy, 3, 0, TAU);
      ctx.fillStyle = "rgba(93,255,143,.9)";
      ctx.fill();
    };

    if (reduceMotion) {
      draw(0.9);
    } else {
      let angle = 0;
      const loop = () => {
        angle = (angle + 0.014) % TAU;
        draw(angle);
        window.requestAnimationFrame(loop);
      };
      window.requestAnimationFrame(loop);
    }
  }

  /* ---------------------------------------------------------------- reveal */
  const reveals = Array.from(document.querySelectorAll(".reveal"));
  if ("IntersectionObserver" in window && !reduceMotion) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          e.target.classList.add("in");
          io.unobserve(e.target);
        }
      }
    }, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
    reveals.forEach((el) => io.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add("in"));
  }

  /* --------------------------------------------------------------- counters */
  const counters = Array.from(document.querySelectorAll("[data-count]"));
  const runCounter = (el) => {
    const target = Number(el.dataset.count || 0);
    const suffix = el.dataset.suffix || "";
    if (reduceMotion) { el.textContent = target + suffix; return; }
    const start = performance.now();
    const dur = 1300;
    const frame = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = Math.round(target * eased) + suffix;
      if (t < 1) window.requestAnimationFrame(frame);
    };
    window.requestAnimationFrame(frame);
  };
  if ("IntersectionObserver" in window && !reduceMotion) {
    const co = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) { runCounter(e.target); co.unobserve(e.target); }
      }
    }, { threshold: 0.5 });
    counters.forEach((el) => co.observe(el));
  } else {
    counters.forEach(runCounter);
  }

  /* -------------------------------------------------------------- nav state */
  const nav = document.getElementById("nav");
  const menuBtn = document.getElementById("menu-btn");
  if (menuBtn && nav) {
    menuBtn.addEventListener("click", () => {
      const open = nav.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
    nav.querySelectorAll("a").forEach((a) => a.addEventListener("click", () => {
      nav.classList.remove("open");
      menuBtn.setAttribute("aria-expanded", "false");
    }));
  }
  const navLinks = Array.from(document.querySelectorAll(".nav a"));
  const linkFor = new Map(navLinks.map((a) => [a.getAttribute("href").slice(1), a]));
  if ("IntersectionObserver" in window) {
    const so = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        navLinks.forEach((a) => a.classList.remove("active"));
        linkFor.get(e.target.id)?.classList.add("active");
      }
    }, { rootMargin: "-45% 0px -50% 0px" });
    linkFor.forEach((_, id) => {
      const section = document.getElementById(id);
      if (section) so.observe(section);
    });
  }

  /* ---------------------------------------------------------- scroll progress */
  const bar = document.getElementById("scroll-progress");
  if (bar) {
    const update = () => {
      const doc = document.documentElement;
      const max = doc.scrollHeight - doc.clientHeight;
      bar.style.width = max > 0 ? `${(doc.scrollTop / max) * 100}%` : "0%";
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
  }

  /* ----------------------------------------------------------------- filters */
  const filterBtns = Array.from(document.querySelectorAll(".filter-btn"));
  const moduleCards = Array.from(document.querySelectorAll(".module-card"));
  filterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const filter = btn.dataset.filter || "all";
      filterBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle("is-active", on);
        b.setAttribute("aria-selected", String(on));
      });
      moduleCards.forEach((card) => {
        const cats = (card.dataset.cat || "").split(/\s+/);
        card.classList.toggle("is-hidden", filter !== "all" && !cats.includes(filter));
      });
    });
  });

  /* ------------------------------------------------------------------ lightbox */
  const shots = Array.from(document.querySelectorAll(".shot"));
  const lightbox = document.getElementById("lightbox");
  const lbImg = document.getElementById("lb-img");
  const lbCap = document.getElementById("lb-cap");
  let lbIndex = 0;
  let lbReturnFocus = null;

  const openLightbox = (index) => {
    if (!lightbox || !shots.length) return;
    lbIndex = (index + shots.length) % shots.length;
    const shot = shots[lbIndex];
    const img = shot.querySelector("img");
    lbImg.src = img.getAttribute("src");
    lbImg.alt = img.getAttribute("alt") || "";
    lbCap.textContent = shot.dataset.caption || img.getAttribute("alt") || "";
    lightbox.hidden = false;
    document.body.style.overflow = "hidden";
    document.getElementById("lb-close")?.focus();
  };
  const closeLightbox = () => {
    if (!lightbox) return;
    lightbox.hidden = true;
    document.body.style.overflow = "";
    lbReturnFocus?.focus();
  };
  const stepLightbox = (delta) => openLightbox(lbIndex + delta);

  shots.forEach((shot, i) => {
    shot.addEventListener("click", () => { lbReturnFocus = shot; openLightbox(i); });
    shot.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        lbReturnFocus = shot;
        openLightbox(i);
      }
    });
  });
  document.getElementById("lb-close")?.addEventListener("click", closeLightbox);
  document.getElementById("lb-prev")?.addEventListener("click", () => stepLightbox(-1));
  document.getElementById("lb-next")?.addEventListener("click", () => stepLightbox(1));
  lightbox?.addEventListener("click", (e) => { if (e.target === lightbox) closeLightbox(); });
  document.addEventListener("keydown", (e) => {
    if (!lightbox || lightbox.hidden) return;
    if (e.key === "Escape") closeLightbox();
    else if (e.key === "ArrowLeft") stepLightbox(-1);
    else if (e.key === "ArrowRight") stepLightbox(1);
  });

  /* -------------------------------------------------------------------- copy */
  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
      ta.remove();
      return ok;
    }
  };
  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const code = btn.closest(".term")?.querySelector("pre code");
      if (!code) return;
      const ok = await copyText(code.textContent);
      const label = btn.querySelector("span");
      if (label) {
        const old = label.textContent;
        label.textContent = ok ? "COPIED" : "FAILED";
        btn.classList.toggle("copied", ok);
        window.setTimeout(() => { label.textContent = old; btn.classList.remove("copied"); }, 1600);
      }
    });
  });

  /* -------------------------------------------------------------------- year */
  const year = document.getElementById("year");
  if (year) year.textContent = String(new Date().getFullYear());
})();
