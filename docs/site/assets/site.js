(function () {
  "use strict";

  var THEME_KEY = "youji.site.theme";
  var themeToggle = document.querySelector("[data-theme-toggle]");

  function applyTheme(theme, persist) {
    document.documentElement.dataset.theme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0f1412" : "#ffffff");
    document.querySelectorAll("[data-light-href]").forEach(function (link) {
      var next = link.getAttribute("data-" + theme + "-href");
      if (next) link.setAttribute("href", next);
    });
    if (themeToggle) {
      var dark = theme === "dark";
      themeToggle.setAttribute("aria-pressed", String(dark));
      var label = dark ? "切换到浅色模式" : "切换到深色模式";
      themeToggle.setAttribute("aria-label", label);
      themeToggle.setAttribute("title", label);
    }
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, theme);
      } catch (error) {
        /* 隐私模式下忽略存储失败 */
      }
    }
    syncLightboxTheme();
  }

  var lightboxBox = null;
  var lightboxImg = null;
  var lightboxCaption = null;
  var lightboxClose = null;
  var lightboxTrigger = null;
  var lightboxHideTimer = 0;

  function themeHref(link) {
    var theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    return link.getAttribute("data-" + theme + "-href") || link.getAttribute("href");
  }

  function buildLightbox() {
    if (lightboxBox) return;
    lightboxBox = document.createElement("div");
    lightboxBox.className = "lightbox";
    lightboxBox.hidden = true;
    lightboxBox.innerHTML =
      '<div class="lightbox-backdrop" data-lightbox-close></div>' +
      '<figure class="lightbox-panel" role="dialog" aria-modal="true" aria-label="图片预览">' +
      '<button class="lightbox-close" type="button" aria-label="关闭图片预览" data-lightbox-close>' +
      '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' +
      "</button>" +
      '<img class="lightbox-img" alt="">' +
      '<figcaption class="lightbox-caption"></figcaption>' +
      "</figure>";
    document.body.appendChild(lightboxBox);
    lightboxImg = lightboxBox.querySelector(".lightbox-img");
    lightboxCaption = lightboxBox.querySelector(".lightbox-caption");
    lightboxClose = lightboxBox.querySelector(".lightbox-close");
    lightboxBox.addEventListener("click", function (event) {
      if (event.target.closest("[data-lightbox-close]")) closeLightbox();
    });
  }

  function openLightbox(trigger) {
    buildLightbox();
    var src = themeHref(trigger);
    if (!src) return;
    var figure = trigger.closest("figure");
    var img = trigger.querySelector("img") || (figure && figure.querySelector("img"));
    lightboxTrigger = trigger;
    lightboxImg.src = src;
    lightboxImg.alt = (img && img.alt) || "产品界面截图";
    var caption = figure && figure.querySelector("figcaption");
    lightboxCaption.textContent = caption ? caption.textContent.trim() : "";
    window.clearTimeout(lightboxHideTimer);
    lightboxBox.hidden = false;
    document.body.classList.add("lightbox-open");
    requestAnimationFrame(function () {
      lightboxBox.classList.add("is-open");
    });
    lightboxClose.focus({ preventScroll: true });
  }

  function closeLightbox() {
    if (!lightboxBox || lightboxBox.hidden) return;
    lightboxBox.classList.remove("is-open");
    document.body.classList.remove("lightbox-open");
    var trigger = lightboxTrigger;
    lightboxTrigger = null;
    lightboxHideTimer = window.setTimeout(function () {
      lightboxBox.hidden = true;
      lightboxImg.removeAttribute("src");
    }, 180);
    if (trigger) trigger.focus({ preventScroll: true });
  }

  function syncLightboxTheme() {
    if (!lightboxBox || lightboxBox.hidden || !lightboxTrigger) return;
    var src = themeHref(lightboxTrigger);
    if (src) lightboxImg.src = src;
  }

  document.querySelectorAll("a.shot-link, a.shot-open").forEach(function (link) {
    link.setAttribute("aria-haspopup", "dialog");
  });

  document.addEventListener("click", function (event) {
    var trigger = event.target.closest("a.shot-link, a.shot-open");
    if (!trigger) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openLightbox(trigger);
  });

  document.addEventListener("keydown", function (event) {
    if (!lightboxBox || lightboxBox.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeLightbox();
    } else if (event.key === "Tab") {
      event.preventDefault();
      lightboxClose.focus();
    }
  });

  var videoBox = null;
  var videoEl = null;
  var videoCaption = null;
  var videoClose = null;
  var videoTrigger = null;
  var videoHideTimer = 0;

  function buildVideoModal() {
    if (videoBox) return;
    videoBox = document.createElement("div");
    videoBox.className = "video-modal";
    videoBox.hidden = true;
    videoBox.innerHTML =
      '<div class="video-backdrop" data-video-close></div>' +
      '<figure class="video-panel" role="dialog" aria-modal="true" aria-label="功能演示视频">' +
      '<button class="lightbox-close video-close" type="button" aria-label="关闭视频演示" data-video-close>' +
      '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>' +
      "</button>" +
      '<video class="video-player" controls playsinline preload="metadata"></video>' +
      '<figcaption class="video-caption"></figcaption>' +
      "</figure>";
    document.body.appendChild(videoBox);
    videoEl = videoBox.querySelector(".video-player");
    videoCaption = videoBox.querySelector(".video-caption");
    videoClose = videoBox.querySelector(".video-close");
    videoBox.addEventListener("click", function (event) {
      if (event.target.closest("[data-video-close]")) closeVideo();
    });
  }

  function openVideo(card) {
    buildVideoModal();
    videoTrigger = card;
    var title = card.getAttribute("data-title") || "功能演示";
    var desc = card.getAttribute("data-desc") || "";
    videoEl.src = card.getAttribute("data-video") || "";
    videoEl.poster = card.getAttribute("data-poster") || "";
    videoCaption.textContent = desc ? title + " · " + desc : title;
    window.clearTimeout(videoHideTimer);
    videoBox.hidden = false;
    document.body.classList.add("lightbox-open");
    requestAnimationFrame(function () {
      videoBox.classList.add("is-open");
    });
    videoClose.focus({ preventScroll: true });
    var played = videoEl.play();
    if (played && typeof played.catch === "function") played.catch(function () {});
  }

  function closeVideo() {
    if (!videoBox || videoBox.hidden) return;
    videoEl.pause();
    videoBox.classList.remove("is-open");
    document.body.classList.remove("lightbox-open");
    var trigger = videoTrigger;
    videoTrigger = null;
    videoHideTimer = window.setTimeout(function () {
      videoBox.hidden = true;
      videoEl.removeAttribute("src");
      videoEl.removeAttribute("poster");
      videoEl.load();
    }, 180);
    if (trigger) trigger.focus({ preventScroll: true });
  }

  document.querySelectorAll(".video-card").forEach(function (card) {
    card.setAttribute("aria-haspopup", "dialog");
  });

  document.addEventListener("click", function (event) {
    var card = event.target.closest(".video-card");
    if (!card) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openVideo(card);
  });

  document.addEventListener("keydown", function (event) {
    if (!videoBox || videoBox.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeVideo();
    }
  });

  if (themeToggle) {
    applyTheme(document.documentElement.dataset.theme || "light", false);
    themeToggle.addEventListener("click", function () {
      applyTheme(
        document.documentElement.dataset.theme === "dark" ? "light" : "dark",
        true
      );
    });
  }

  var head = document.querySelector(".site-head");
  if (head) {
    var onScroll = function () {
      head.classList.toggle("is-scrolled", window.scrollY > 8);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }

  var toggle = document.querySelector(".nav-toggle");
  var menu = document.querySelector(".mobile-menu");
  if (toggle && menu) {
    toggle.addEventListener("click", function () {
      var open = toggle.getAttribute("aria-expanded") === "true";
      toggle.setAttribute("aria-expanded", String(!open));
      menu.classList.toggle("is-open", !open);
    });
    menu.addEventListener("click", function (event) {
      if (event.target.closest("a")) {
        toggle.setAttribute("aria-expanded", "false");
        menu.classList.remove("is-open");
      }
    });
  }

  var revealItems = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && revealItems.length) {
    var revealObserver = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("in");
            revealObserver.unobserve(entry.target);
          }
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
    );
    revealItems.forEach(function (item) {
      revealObserver.observe(item);
    });
  } else {
    revealItems.forEach(function (item) {
      item.classList.add("in");
    });
  }

  var pageNav = document.querySelector(".side-nav");
  if (pageNav) {
    var navLinks = Array.prototype.slice.call(pageNav.querySelectorAll("a[href^='#']"));
    var sections = navLinks
      .map(function (link) {
        return document.querySelector(link.getAttribute("href"));
      })
      .filter(Boolean);
    if ("IntersectionObserver" in window && sections.length) {
      var navObserver = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            navLinks.forEach(function (link) {
              link.classList.toggle(
                "is-active",
                link.getAttribute("href") === "#" + entry.target.id
              );
            });
          });
        },
        { rootMargin: "-20% 0px -65% 0px", threshold: 0 }
      );
      sections.forEach(function (section) {
        navObserver.observe(section);
      });
    }
  }

  var toc = document.querySelector(".docs-toc");
  var docsBody = document.querySelector(".docs-body");
  if (toc && docsBody) {
    var tocLinks = Array.prototype.slice.call(toc.querySelectorAll("a[href^='#']"));
    var docSections = tocLinks
      .map(function (link) {
        return document.getElementById(link.getAttribute("href").slice(1));
      })
      .filter(Boolean);
    if ("IntersectionObserver" in window && docSections.length) {
      var tocObserver = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            tocLinks.forEach(function (link) {
              link.classList.toggle(
                "is-active",
                link.getAttribute("href") === "#" + entry.target.id
              );
            });
          });
        },
        { rootMargin: "-16% 0px -70% 0px", threshold: 0 }
      );
      docSections.forEach(function (section) {
        tocObserver.observe(section);
      });
    }
  }

  var docsToggle = document.querySelector("[data-docs-toggle]");
  var docsSide = document.querySelector(".docs-side");
  if (docsToggle && docsSide) {
    var setDocsDrawer = function (open) {
      docsSide.classList.toggle("is-open", open);
      document.body.classList.toggle("docs-drawer-open", open);
      docsToggle.setAttribute("aria-expanded", String(open));
    };
    docsToggle.addEventListener("click", function () {
      setDocsDrawer(!docsSide.classList.contains("is-open"));
    });
    docsSide.addEventListener("click", function (event) {
      if (event.target.closest("a[href^='#']") || event.target.closest("[data-docs-close]")) {
        setDocsDrawer(false);
      }
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && docsSide.classList.contains("is-open")) {
        setDocsDrawer(false);
      }
    });
  }

  document.querySelectorAll(".docs-side details").forEach(function (detail, index) {
    if (index === 0) detail.open = true;
  });
})();
