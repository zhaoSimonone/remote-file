(function () {
  'use strict';

  const tabs = document.querySelectorAll('.variant-tab');
  const panels = document.querySelectorAll('.variant');

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const variant = tab.dataset.variant;
      tabs.forEach((item) => item.classList.toggle('active', item === tab));
      panels.forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === variant));
    });
  });
})();
