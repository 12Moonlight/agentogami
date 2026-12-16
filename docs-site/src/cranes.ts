// The docs home picture: paper cranes rising from an open book, drawn as one inline SVG at build time (no script on the page).
// The motion is in styles/custom.css: it plays once when the page opens and then rests; under reduced motion the finished
// picture is shown at once. The crane is the same eight facets as the brand's crane mark (packages/brand/CraneMark.tsx).

type Facet = { tone: 'pl' | 'pd' | 'hd'; wing: boolean; points: string };
const CRANE: Facet[] = [
  { tone: 'pd', wing: false, points: '33,37 47,9 42,37' },
  { tone: 'pl', wing: false, points: '16,41 2,27 23,43' },
  { tone: 'pl', wing: false, points: '16,41 34,31 47,41' },
  { tone: 'pd', wing: false, points: '16,41 47,41 31,51' },
  { tone: 'pl', wing: false, points: '42,43 57,15 48,41' },
  { tone: 'pl', wing: true, points: '25,39 17,5 33,38' },
  { tone: 'pd', wing: true, points: '17,5 40,39 33,38' },
  { tone: 'hd', wing: false, points: '57,15 63.5,22 57.5,20.5' },
];
const polygons = (facets: Facet[]) => facets.map(f => `<polygon class="${f.tone}" points="${f.points}"/>`).join('');

const COUNT = 15;
const crane = (index: number): string => {
  const t = index / (COUNT - 1);
  const turn = t * 9.4 + 0.3; // the cranes climb in a spiral that widens as it rises
  const x = 320 + Math.sin(turn) * (28 + t * 190);
  const y = 258 - t * 214;
  const flip = Math.cos(turn) < 0; // the far side of the spiral faces the other way and sits a little smaller
  const scale = (0.36 + t * 0.46) * (flip ? 0.82 : 1);
  const dx = ((320 - x) / scale) * (flip ? -1 : 1); // where it starts: on the open book
  const dy = (292 - y) / scale;
  const place = `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${(flip ? -scale : scale).toFixed(2)} ${scale.toFixed(2)}) translate(-32 -32)`;
  const from = `--i:${index};--dx:${dx.toFixed(0)}px;--dy:${dy.toFixed(0)}px`;
  return `<g transform="${place}"><g class="rise" style="${from}">${polygons(CRANE.filter(f => !f.wing))}<g class="wing">${polygons(CRANE.filter(f => f.wing))}</g></g></g>`;
};

const BOOK = `<g class="book"><ellipse class="shadow" cx="320" cy="320" rx="200" ry="10"/><rect class="cover" x="128" y="296" width="384" height="18" rx="4"/>`
  + `<path class="page2" d="M320 300 Q240 270 140 282 L140 304 Q240 296 320 314 Z"/><path class="page" d="M320 300 Q400 270 500 282 L500 304 Q400 296 320 314 Z"/>`
  + `<path class="page" d="M320 300 Q240 266 146 276 L146 298 Q240 290 320 308 Z"/><path class="page" d="M320 300 Q400 266 494 276 L494 298 Q400 290 320 308 Z"/>`
  + `<path class="line" d="M170 286 Q240 278 300 292 M176 294 Q240 286 300 300 M340 292 Q400 278 470 286 M340 300 Q400 286 464 294"/></g>`;

/** The hero picture of the docs home, as the HTML Starlight's `hero.image.html` takes. */
export const heroCranes = (): string =>
  `<svg class="agm-cranes" viewBox="80 0 480 340" role="img" aria-label="Paper cranes rise from an open book">${BOOK}<g class="flock">${Array.from({ length: COUNT }, (_, i) => crane(i)).join('')}</g></svg>`;
