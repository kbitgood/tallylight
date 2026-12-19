import { expect } from "bun:test";

// Record the closed shadow tree without needing a running browser or Zoom account.
class Element {
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: Element[] = [];
  textContent = "";
  removed = false;
  shadow?: Element;
  constructor(public tag: string) {}
  append(...nodes: Element[]) { this.children.push(...nodes); }
  setAttribute(key: string, value: string) { this.attrs[key] = value; }
  remove() { this.removed = true; }
  attachShadow({mode}: {mode: string}) {
    if (mode !== "closed") throw Error("expected a closed shadow root");
    return this.shadow = new Element("shadow");
  }
}

export function bannerFixture() {
  const body = new Element("body");
  const timers: {run: () => void, ms: number}[] = [];
  return {
    document: {
      body, documentElement: {},
      createElement: (tag: string) => new Element(tag),
      createElementNS: (ns: string, tag: string) => {
        if (ns !== "http://www.w3.org/2000/svg") throw Error("expected SVG");
        return new Element(tag);
      },
    },
    setTimeout(run: () => void, ms: number) { timers.push({run, ms}); },
    messages() {
      return body.children.map(host => {
        const panel = host.shadow!.children[0];
        expect(host.style.cssText).toContain("pointer-events:none");
        expect(panel.attrs).toMatchObject({role: "status", "aria-atomic": "true"});
        const [svg, copy] = panel.children;
        expect(svg.attrs["aria-hidden"]).toBe("true");
        expect(svg.children.map(node => node.tag)).toEqual([...Array(5).fill("path"), "circle"]);
        expect(svg.children[5].attrs).toMatchObject({fill: "#ff5296", stroke: "#ffffff"});
        expect(copy.children[0].textContent).toBe("Tallylight");
        const status = copy.children[1];
        const value = status.children[0];
        expect(value.style.whiteSpace).toBe("nowrap");
        expect(value.textContent).toMatch(/^(In a meeting|Available|Away)$/);
        return status.textContent + value.textContent;
      });
    },
    checkDismissal() {
      expect(timers.length).toBe(body.children.length);
      expect(body.children.filter(node => !node.removed)).toEqual([body.children.at(-1)!]);
      for (const {run, ms} of timers) {
        expect(ms).toBe(3500);
        run();
      }
      expect(body.children.every(node => node.removed)).toBe(true);
    },
  };
}
