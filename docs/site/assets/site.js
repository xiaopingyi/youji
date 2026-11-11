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
  }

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
