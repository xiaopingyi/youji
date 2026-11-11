(() => {
  const nodes = Array.from(document.querySelectorAll('.reveal'));
  if (!nodes.length) return;

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce || !('IntersectionObserver' in window)) {
    nodes.forEach((node) => node.classList.add('is-in'));
    return;
  }

  const groups = new Map();
  nodes.forEach((node) => {
    const parent = node.parentElement;
    const list = groups.get(parent) || [];
    list.push(node);
    groups.set(parent, list);
  });
  groups.forEach((list) => {
    list.forEach((node, index) => {
      node.style.setProperty('--d', `${Math.min(index, 6) * 70}ms`);
    });
  });

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        observer.unobserve(entry.target);
      });
    },
    { rootMargin: '0px 0px -8% 0px', threshold: 0.08 },
  );
  nodes.forEach((node) => observer.observe(node));
})();
