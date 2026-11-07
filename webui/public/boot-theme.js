;(function () {
  try {
    var mode = localStorage.getItem('ops-agent.theme') || 'light'
    var dark =
      mode === 'dark' ||
      (mode === 'system' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  } catch (error) {
    document.documentElement.dataset.theme = 'light'
  }
})()
