import { describe, it, expect, beforeEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { computeParagraphRange, normalizeBoundary, rangesAreEquivalent } from './paragraph';

/**
 * 集成测试：段落范围 → CFI → 反解 → 校验
 *
 * 使用真实 epub.js 的 EpubCFI 实现，验证「整段」链路的坐标一致性。
 * 这组测试直接针对线上 Toast「定位信息校验失败」的根因：
 * epub.js 的 pathTo() 不识别「元素末尾」语义，会把 childNodes.length
 * 当成字符偏移写进 CFI。
 */

let dom: JSDOM;
let doc: Document;
let win: Window;

// epub.js 的 EpubCFI 需要全局 DOM 环境
(globalThis as any).Node = undefined;   // 每次重新注入

async function loadEpubCFI() {
  const mod = await import('epubjs');
  const anyMod = mod as any;
  const Ctor = anyMod.EpubCFI || (anyMod.default && anyMod.default.EpubCFI);
  if (!Ctor) throw new Error('EpubCFI 不可用');
  return Ctor;
}

beforeEach(() => {
  dom = new JSDOM(
    '<!doctype html><html><body><div id="book">' +
      '<p id="p1">Hello world</p>' +
      '<p id="p2">Second paragraph</p>' +
      '</div></body></html>',
    { url: 'http://localhost/' }
  );
  doc = dom.window.document;
  win = dom.window as unknown as Window;

  // epub.js 的 findNode 依赖全局 XPathResult / Node 等
  (globalThis as any).window = dom.window;
  (globalThis as any).document = doc;
  (globalThis as any).Node = dom.window.Node;
  (globalThis as any).NodeFilter = dom.window.NodeFilter;
  (globalThis as any).XPathResult = (dom.window as any).XPathResult;
});

/** 用给定 Range 生成 CFI，再反解回来 */
async function roundtrip(range: Range): Promise<{ cfi: string; back: Range | null }> {
  const EpubCFI = await loadEpubCFI();
  const cfi = new EpubCFI(range, '/6/2').toString();
  let back: Range | null = null;
  try {
    back = new EpubCFI(cfi).toRange(doc);
  } catch {
    back = null;
  }
  return { cfi, back };
}

/** 把元素边界范围规范化到文本边界（复刻 handleSelectParagraph 的处理） */
function toTextBoundaryRange(r: Range): Range {
  const out = doc.createRange();
  const ns = normalizeBoundary(r.startContainer, r.startOffset, true);
  const ne = normalizeBoundary(r.endContainer, r.endOffset, false);
  out.setStart(ns.node, ns.offset);
  out.setEnd(ne.node, ne.offset);
  return out;
}

describe('根因证据：元素边界直接生成 CFI 会截断', () => {
  it('setEnd(p, childNodes.length) 生成的 CFI 只覆盖 1 个字符', async () => {
    const p2 = doc.getElementById('p2')!;

    const elemRange = doc.createRange();
    elemRange.setStart(p2, 0);
    elemRange.setEnd(p2, p2.childNodes.length);   // = 1（只有一个 text 子节点）

    expect(elemRange.toString()).toBe('Second paragraph');

    const { cfi, back } = await roundtrip(elemRange);

    // 这就是缺陷本身：CFI 末端是 "/1:1"（字符偏移 1），不是段落末尾
    expect(cfi).toContain('/1:1)');
    expect(back).not.toBeNull();
    expect(back!.toString()).toBe('S');            // 只还原出 1 个字符
    expect(back!.toString()).not.toBe(elemRange.toString());
  });

  it('规范化到文本边界后，CFI 往返完整', async () => {
    const p2 = doc.getElementById('p2')!;

    const elemRange = doc.createRange();
    elemRange.setStart(p2, 0);
    elemRange.setEnd(p2, p2.childNodes.length);

    const fixed = toTextBoundaryRange(elemRange);
    expect(fixed.toString()).toBe('Second paragraph');

    const { cfi, back } = await roundtrip(fixed);

    expect(cfi).toContain('/1:16)');               // 完整长度
    expect(back).not.toBeNull();
    expect(back!.toString()).toBe('Second paragraph');
    expect(rangesAreEquivalent(back!, fixed)).toBe(true);
  });
});

describe('整段链路：computeParagraphRange → 规范化 → CFI → 校验', () => {
  async function runChain(selectionRange: Range) {
    const result = computeParagraphRange(selectionRange, doc, win);
    expect(result.ok).toBe(true);
    const paraRange = result.range!;
    const fixed = toTextBoundaryRange(paraRange);
    const { cfi, back } = await roundtrip(fixed);
    return { result, paraRange, fixed, cfi, back };
  }

  it('普通 <p> 中选一个词 → 整段 → CFI 往返通过', async () => {
    const p2 = doc.getElementById('p2')!;
    const sel = doc.createRange();
    sel.setStart(p2.firstChild!, 7);
    sel.setEnd(p2.firstChild!, 16);   // "paragraph"

    const { result, fixed, back } = await runChain(sel);

    expect(result.text).toBe('Second paragraph');
    expect(fixed.toString()).toBe('Second paragraph');
    expect(back).not.toBeNull();
    expect(back!.toString()).toBe('Second paragraph');
    expect(rangesAreEquivalent(back!, fixed)).toBe(true);
  });

  it('跨两段 → 整段 → CFI 往返通过且覆盖两段', async () => {
    const p1 = doc.getElementById('p1')!;
    const p2 = doc.getElementById('p2')!;

    const sel = doc.createRange();
    sel.setStart(p1.firstChild!, 6);   // "world"
    sel.setEnd(p2.firstChild!, 6);     // "Second"

    const { result, fixed, back } = await runChain(sel);

    expect(result.text).toBe('Hello worldSecond paragraph');
    expect(back!.toString()).toBe('Hello worldSecond paragraph');
    expect(rangesAreEquivalent(back!, fixed)).toBe(true);
  });

  it('段落含 <em> 内联元素时，CFI 往返仍然完整', async () => {
    doc.body.innerHTML =
      '<div id="book"><p id="p1">A <em>very</em> long sentence here.</p></div>';

    const p1 = doc.getElementById('p1')!;
    const sel = doc.createRange();
    // 从 "very" 内部选起
    const em = p1.querySelector('em')!;
    sel.setStart(em.firstChild!, 1);
    sel.setEnd(em.firstChild!, 3);

    const result = computeParagraphRange(sel, doc, win);
    expect(result.ok).toBe(true);

    const fixed = toTextBoundaryRange(result.range!);
    const { back } = await roundtrip(fixed);

    expect(back).not.toBeNull();
    expect(back!.toString()).toBe(result.range!.toString());
    expect(rangesAreEquivalent(back!, fixed)).toBe(true);
  });

  it('重复文本的第二段：还原位置仍是第二段（不靠文本判等）', async () => {
    doc.body.innerHTML =
      '<div id="book">' +
      '<p id="a">Same text</p>' +
      '<p id="b">Same text</p>' +
      '</div>';

    const b = doc.getElementById('b')!;
    const sel = doc.createRange();
    sel.setStart(b.firstChild!, 0);
    sel.setEnd(b.firstChild!, 4);   // "Same"

    const result = computeParagraphRange(sel, doc, win);
    expect(result.ok).toBe(true);
    expect(result.text).toBe('Same text');

    const fixed = toTextBoundaryRange(result.range!);
    const { back } = await roundtrip(fixed);

    expect(back).not.toBeNull();
    // 关键：用 DOM 边界证明落在第二段，而不是靠文本相等
    expect(back!.startContainer.parentElement!.id).toBe('b');
    expect(rangesAreEquivalent(back!, fixed)).toBe(true);
  });

  it('无法识别的结构不会误选其他段落', () => {
    doc.body.innerHTML =
      '<div id="book"><div id="wrap">孤立文本<p id="p1">真段落</p></div></div>';

    const wrap = doc.getElementById('wrap')!;
    const p1 = doc.getElementById('p1')!;
    const sel = doc.createRange();
    sel.setStart(wrap.firstChild!, 0);
    sel.setEnd(p1.firstChild!, 2);

    const result = computeParagraphRange(sel, doc, win);
    expect(result.ok).toBe(false);
    expect(result.reason).toBeTruthy();
    expect(result.range).toBeUndefined();   // 不产出任何范围
  });
});
