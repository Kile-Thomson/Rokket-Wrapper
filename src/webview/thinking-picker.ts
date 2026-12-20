// ============================================================
// Effort Picker — dropdown for selecting effort/reasoning level
// ============================================================

import { state } from "./state";
import { escapeHtml } from "./helpers";
import { createFocusTrap, saveFocus, restoreFocus } from "./a11y";
import type { ThinkingLevel } from "../shared/types";

// ============================================================
// Constants
// ============================================================

interface ThinkingOption {
  level: ThinkingLevel;
  label: string;
  description: string;
}

const THINKING_OPTIONS: ThinkingOption[] = [
  { level: "off",     label: "Default", description: "Use CLI settings" },
  { level: "none",    label: "None",    description: "No reasoning" },
  { level: "minimal", label: "Minimal", description: "Brief internal reasoning" },
  { level: "low",     label: "Low",     description: "Light effort" },
  { level: "medium",  label: "Medium",  description: "Moderate effort" },
  { level: "high",    label: "High",    description: "Deep effort" },
  { level: "xhigh",   label: "Extra high", description: "Extra reasoning" },
  { level: "max",     label: "Max",     description: "Maximum effort" },
  { level: "ultra",   label: "Ultra",   description: "Use ultra effort" },
  { level: "persistent", label: "Persistent", description: "Long tasks" },
];

// ============================================================
// Module state
// ============================================================

let visible = false;
let triggerEl: HTMLElement | null = null;
let activeIndex = -1;
let focusTrapHandler: ((e: KeyboardEvent) => void) | null = null;

// ============================================================
// Dependencies injected via init()
// ============================================================

let pickerEl: HTMLElement;
let thinkingBadgeEl: HTMLElement;
let vscode: { postMessage(msg: unknown): void };
let onThinkingChanged: () => void;

// ============================================================
// Public API
// ============================================================

export function isVisible(): boolean {
  return visible;
}

export function toggle(): void {
  if (visible) {
    hide();
  } else {
    show();
  }
}

export function show(): void {
  const options = getAvailableOptions();
  if (options.length === 0) return;
  triggerEl = saveFocus();
  visible = true;
  activeIndex = -1;
  render(options);
}

export function hide(): void {
  visible = false;
  if (focusTrapHandler) {
    pickerEl.removeEventListener("keydown", focusTrapHandler);
    focusTrapHandler = null;
  }
  pickerEl.classList.add("gsd-hidden");
  pickerEl.onkeydown = null;
  pickerEl.innerHTML = "";
  restoreFocus(triggerEl);
  triggerEl = null;
}

/** Revalidate the open picker after a model, effort, or catalog update. */
export function refresh(): void {
  if (!visible) return;
  const options = getAvailableOptions();
  if (options.length === 0) {
    hide();
  } else {
    render(options);
  }
}

// ============================================================
// Model capability detection
// ============================================================

function getAvailableOptions(): ThinkingOption[] {
  const selected = state.model;
  if (!selected) return [];

  const model = state.availableModels.find(m => m.id === selected.id && m.provider === selected.provider);
  if (state.modelsLoaded && model?.reasoning !== true) return [];

  // Use conservative levels before discovery or for a matching legacy row only.
  const levels: readonly ThinkingLevel[] = model?.effortLevels ?? ["low", "medium", "high"];
  const options = THINKING_OPTIONS.filter(o => o.level === "off" || levels.includes(o.level));
  return options.length > 1 ? options : [];
}

// ============================================================
// Rendering
// ============================================================

function render(levels: ThinkingOption[]): void {
  const currentLevel = state.thinkingLevel || "off";

  const parts: string[] = [];
  parts.push(`<div class="gsd-thinking-picker-header">
    <span class="gsd-thinking-picker-title" id="thinkingPickerTitle">Effort</span>
    <button class="gsd-thinking-picker-close" id="thinkingPickerClose" aria-label="Close thinking picker">✕</button>
  </div>`);

  // Set initial activeIndex to current level
  if (activeIndex < 0 || activeIndex >= levels.length) {
    activeIndex = levels.findIndex(o => o.level === currentLevel);
    if (activeIndex < 0) activeIndex = 0;
  }

  parts.push(`<div class="gsd-thinking-picker-list" role="listbox" aria-labelledby="thinkingPickerTitle">`);

  for (let i = 0; i < levels.length; i++) {
    const opt = levels[i];
    const isCurrent = opt.level === currentLevel;
    const isFocused = i === activeIndex;
    const classes = [
      "gsd-thinking-picker-item",
      isCurrent ? "active" : "",
      isFocused ? "focused" : "",
    ].filter(Boolean).join(" ");

    parts.push(`<div class="${classes}" role="option" aria-selected="${isCurrent}" tabindex="${isFocused ? "0" : "-1"}" data-level="${opt.level}" data-idx="${i}">
      <div class="gsd-thinking-picker-item-main">
        ${isCurrent ? '<span class="gsd-thinking-picker-dot">●</span>' : '<span class="gsd-thinking-picker-dot-spacer"></span>'}
        <span class="gsd-thinking-picker-label">${escapeHtml(opt.label)}</span>
      </div>
      <span class="gsd-thinking-picker-desc">${escapeHtml(opt.description)}</span>
    </div>`);
  }

  parts.push(`</div>`);

  pickerEl.classList.remove("gsd-hidden");
  pickerEl.innerHTML = parts.join("");
  pickerEl.setAttribute("role", "dialog");
  pickerEl.setAttribute("aria-modal", "true");
  pickerEl.setAttribute("aria-labelledby", "thinkingPickerTitle");

  // Attach focus trap (remove old one first to avoid duplicates on re-render)
  if (focusTrapHandler) {
    pickerEl.removeEventListener("keydown", focusTrapHandler);
  }
  focusTrapHandler = createFocusTrap(pickerEl);
  pickerEl.addEventListener("keydown", focusTrapHandler);

  // Position relative to the thinking badge
  const badgeRect = thinkingBadgeEl.getBoundingClientRect();
  const appEl = pickerEl.offsetParent as HTMLElement | null;
  const appRect = appEl?.getBoundingClientRect() ?? { left: 0, top: 0, width: window.innerWidth };
  let left = badgeRect.left - appRect.left;
  // Clamp so the picker doesn't overflow the right edge
  const maxLeft = appRect.width - 248; // 240px picker + 8px margin
  if (left > maxLeft) left = maxLeft;
  if (left < 4) left = 4;
  pickerEl.style.left = `${left}px`;
  pickerEl.style.top = `${badgeRect.bottom - appRect.top + 4}px`;

  // Wire close button
  pickerEl.querySelector("#thinkingPickerClose")?.addEventListener("click", hide);

  const items = pickerEl.querySelectorAll(".gsd-thinking-picker-item");
  const totalItems = items.length;

  function selectLevel(el: HTMLElement): void {
    const level = el.dataset.level as ThinkingLevel;
    if (level === currentLevel) {
      hide();
      return;
    }
    // Send the request — state update happens when the extension confirms
    // via thinking_level_changed. No optimistic update to avoid desync
    // if the backend rejects (e.g. model doesn't support reasoning).
    vscode.postMessage({ type: "set_thinking_level", level });
    onThinkingChanged();
    hide();
  }

  // Wire level selection
  items.forEach((el) => {
    el.addEventListener("click", () => selectLevel(el as HTMLElement));
  });

  // Arrow key navigation
  pickerEl.onkeydown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeIndex = Math.min(activeIndex + 1, totalItems - 1);
      focusActiveItem();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      activeIndex = Math.max(activeIndex - 1, 0);
      focusActiveItem();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const active = pickerEl.querySelector(`.gsd-thinking-picker-item[data-idx="${activeIndex}"]`) as HTMLElement | null;
      if (active) selectLevel(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      hide();
    }
  };

  function focusActiveItem(): void {
    items.forEach((el, i) => {
      (el as HTMLElement).tabIndex = i === activeIndex ? 0 : -1;
      if (i === activeIndex) {
        (el as HTMLElement).classList.add("focused");
        (el as HTMLElement).focus();
        (el as HTMLElement).scrollIntoView({ block: "nearest" });
      } else {
        (el as HTMLElement).classList.remove("focused");
      }
    });
  }

  // Focus initial active item
  const initialActive = pickerEl.querySelector(`.gsd-thinking-picker-item[data-idx="${activeIndex}"]`) as HTMLElement | null;
  if (initialActive) initialActive.focus();
}

// ============================================================
// Init
// ============================================================

export interface ThinkingPickerDeps {
  pickerEl: HTMLElement;
  thinkingBadge: HTMLElement;
  vscode: { postMessage(msg: unknown): void };
  onThinkingChanged: () => void;
}

export function init(deps: ThinkingPickerDeps): void {
  pickerEl = deps.pickerEl;
  thinkingBadgeEl = deps.thinkingBadge;
  vscode = deps.vscode;
  onThinkingChanged = deps.onThinkingChanged;

  // Wire up click handler on the badge
  deps.thinkingBadge.addEventListener("click", toggle);

  // Click-outside to close
  document.addEventListener("click", (e: Event) => {
    if (visible) {
      const target = e.target as HTMLElement;
      if (
        !pickerEl.contains(target) &&
        target !== deps.thinkingBadge &&
        !deps.thinkingBadge.contains(target)
      ) {
        hide();
      }
    }
  });
}

