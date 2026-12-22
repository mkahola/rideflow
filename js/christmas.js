// Christmas time (23-26 December): the navigation cursor is Santa's sleigh with
// two pairs of reindeer instead of the blue arrow. It is drawn pointing up, like
// the arrow, and rotated by the same code, so nothing else has to know.

// 23.12 - 26.12, local time. `forced` (the page address has ?santa) is for trying it out.
export function isChristmasTime(date = new Date(), forced = false) {
  return (
    forced ||
    (date.getMonth() === 11 && date.getDate() >= 23 && date.getDate() <= 26)
  );
}

export const ARROW_SVG =
  '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 2 44 45 24 35 4 45Z" fill="#287be0" stroke="#fff" stroke-width="3" stroke-linejoin="round"/><path d="M24 8 38 38 24 31Z" fill="#78b6ff"/></svg>';

// One reindeer from above: head with antlers at the top, body below it.
const deer = (x, y, nose = false) =>
  `<g class="deer" transform="translate(${x} ${y})">
<path d="M-2,1 L-6,-3 M-5,-1.6 L-8.5,-1.2 M-4,-0.2 L-6.5,2.2 M2,1 L6,-3 M5,-1.6 L8.5,-1.2 M4,-0.2 L6.5,2.2" fill="none" stroke="#e8e0cf" stroke-width="2.6" stroke-linecap="round"/>
<path d="M-2,1 L-6,-3 M-5,-1.6 L-8.5,-1.2 M-4,-0.2 L-6.5,2.2 M2,1 L6,-3 M5,-1.6 L8.5,-1.2 M4,-0.2 L6.5,2.2" fill="none" stroke="#6b4423" stroke-width="1.2" stroke-linecap="round"/>
<ellipse cx="0" cy="9.5" rx="4.6" ry="7.2" fill="#8a5a2c" stroke="#fff" stroke-width="1.4" paint-order="stroke"/>
<ellipse cx="0" cy="9.5" rx="2.4" ry="4.6" fill="#a8763f"/>
<circle cx="0" cy="1.6" r="3.4" fill="#8a5a2c" stroke="#fff" stroke-width="1.4" paint-order="stroke"/>
<ellipse cx="-3.6" cy="3.6" rx="1.3" ry="0.8" fill="#8a5a2c"/><ellipse cx="3.6" cy="3.6" rx="1.3" ry="0.8" fill="#8a5a2c"/>
${nose ? '<circle cx="0" cy="-1.6" r="2" fill="#ff2a2a" stroke="#fff" stroke-width="0.8"/>' : '<circle cx="0" cy="-1.3" r="1.1" fill="#2b1a0c"/>'}
</g>`;

export const SANTA_SVG = `<svg viewBox="0 0 48 96" aria-hidden="true">
<g stroke="#d9a21b" stroke-width="1.1" fill="none"><path d="M17,20 L20,50 M31,20 L28,50 M17,38 L20,50 M31,38 L28,50"/><path d="M15,17 V24 M33,17 V24"/></g>
${deer(15, 4, true)}${deer(33, 4)}${deer(15, 24)}${deer(33, 24)}
<g class="sleigh">
<rect x="7" y="48" width="4" height="44" rx="2" fill="#d9a21b" stroke="#fff" stroke-width="1.2" paint-order="stroke"/>
<rect x="37" y="48" width="4" height="44" rx="2" fill="#d9a21b" stroke="#fff" stroke-width="1.2" paint-order="stroke"/>
<path d="M12,52 Q24,44 36,52 L36,88 Q24,92 12,88 Z" fill="#d62c2c" stroke="#fff" stroke-width="1.6" paint-order="stroke" stroke-linejoin="round"/>
<path d="M14,54 Q24,48 34,54" fill="none" stroke="#f3c64a" stroke-width="1.4" stroke-linecap="round"/>
<ellipse cx="24" cy="82" rx="8" ry="5.2" fill="#c9974a"/>
<path d="M19,79.5 Q24,76.5 29,79.5" fill="none" stroke="#8a5a2c" stroke-width="1.2"/>
<circle cx="24" cy="76.6" r="1.5" fill="#2e8b3d"/>
<ellipse cx="24" cy="68" rx="8.4" ry="5.2" fill="#b81f1f"/>
<rect x="15.6" y="67" width="16.8" height="2" fill="#1b1b1b" opacity="0.85"/>
<circle cx="24" cy="61.6" r="4.9" fill="#d62c2c" stroke="#fff" stroke-width="1.2" paint-order="stroke"/>
<path d="M19.4,60.2 A4.9,4.9 0 0 1 28.6,60.2" fill="none" stroke="#fff" stroke-width="2.4"/>
<ellipse cx="24" cy="58.2" rx="3.1" ry="1.9" fill="#f2c8a0"/>
<path d="M21,58.8 Q24,63 27,58.8" fill="#fff"/>
<circle cx="24" cy="64.6" r="2.1" fill="#fff" stroke="#e5e5e5" stroke-width="0.4"/>
</g>
</svg>`;

// The cursor's markup: the arrow, or Santa at Christmas.
export function cursorHtml(christmas) {
  return `<div class="location-arrow${christmas ? " santa" : ""}">${christmas ? SANTA_SVG : ARROW_SVG}</div>`;
}
