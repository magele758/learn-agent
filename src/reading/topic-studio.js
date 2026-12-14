"use strict";

/* Wave 0 contract stub for window.LearnTopicStudio. */
window.LearnTopicStudio = (() => {
  function createBatchImportPanel(_options) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.textContent = "批量粘贴 / arXiv";
    const section = document.createElement("section");
    section.hidden = true;
    return {
      toggle,
      section,
      open() {
        section.hidden = false;
      },
      close() {
        section.hidden = true;
      },
      setTopics() {},
    };
  }

  function createTopicDrawer(_options) {
    const panel = document.createElement("section");
    panel.hidden = true;
    return {
      panel,
      focus() {},
      update() {},
    };
  }

  return { createBatchImportPanel, createTopicDrawer };
})();
