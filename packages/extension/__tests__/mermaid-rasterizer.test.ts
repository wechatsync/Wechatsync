import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  isMermaidSvg,
  extractForeignObjectLines,
  prepareSvgForRasterization,
} from '../src/lib/mermaid-rasterizer'

vi.mock('../src/lib/logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}))

const requireCore = createRequire(resolve(__dirname, '../../core/package.json'))
const workerEntry = resolve(requireCore.resolve('linkedom/package.json'), '../worker.js')
const { parseHTML } = await import(pathToFileURL(workerEntry).href)

describe('mermaid-rasterizer', () => {
  it('detects Mermaid SVGs and ignores normal/UI SVGs', () => {
    const { document } = parseHTML(`
      <html><body>
        <div class="mermaid-flowchart"><svg id="graph-1" viewBox="0 0 300 200"></svg></div>
        <svg id="mermaid-123" viewBox="0 0 300 200"></svg>
        <svg aria-roledescription="flowchart-v2" viewBox="0 0 300 200"></svg>
        <svg class="icon-star" viewBox="0 0 24 24"></svg>
        <div data-wechatsync-ui><svg id="mermaid-ui" viewBox="0 0 300 200"></svg></div>
      </body></html>
    `)
    const svgs = Array.from(document.querySelectorAll('svg'))
    expect(isMermaidSvg(svgs[0])).toBe(true)
    expect(isMermaidSvg(svgs[1])).toBe(true)
    expect(isMermaidSvg(svgs[2])).toBe(true)
    expect(isMermaidSvg(svgs[3])).toBe(false)
    expect(isMermaidSvg(svgs[4])).toBe(false)
  })

  it('extracts multi-line text from foreignObject preserving br and blocks', () => {
    const { document } = parseHTML(`
      <svg>
        <foreignObject x="10" y="20" width="120" height="60">
          <div xmlns="http://www.w3.org/1999/xhtml">
            <span class="nodeLabel">第一行<br/>第二行</span>
            <p>第三行</p>
          </div>
        </foreignObject>
      </svg>
    `)
    const fo = document.querySelector('foreignObject')!
    expect(extractForeignObjectLines(fo)).toEqual(['第一行', '第二行', '第三行'])
  })

  it('prepares SVG: converts foreignObject to native text, preserves style, strips scripts/handlers', () => {
    const { document } = parseHTML(`
      <svg id="mermaid-1" onclick="alert(1)">
        <style>.node rect { fill: #ececff; }</style>
        <script>alert('xss')</script>
        <g class="node">
          <rect width="100" height="40"></rect>
          <foreignObject x="0" y="0" width="100" height="40">
            <div><span>开始<br/>流程</span></div>
          </foreignObject>
        </g>
      </svg>
    `)
    const svg = document.querySelector('svg')!
    const prepared = prepareSvgForRasterization(svg, 320, 180)

    expect(prepared.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg')
    expect(prepared.getAttribute('width')).toBe('320')
    expect(prepared.getAttribute('height')).toBe('180')
    expect(prepared.getAttribute('viewBox')).toBe('0 0 320 180')
    expect(prepared.getAttribute('onclick')).toBeNull()
    expect(prepared.querySelector('script')).toBeNull()
    expect(prepared.querySelector('style')?.textContent).toContain('.node rect')
    expect(prepared.querySelector('foreignObject')).toBeNull()

    const tspans = Array.from(prepared.querySelectorAll('text tspan'))
    expect(tspans.map((t) => t.textContent)).toEqual(['开始', '流程'])
  })

  it('scales SVG width/height by HiDPI factor while keeping logical viewBox', () => {
    const { document } = parseHTML(`
      <svg id="mermaid-2" style="max-width: 300px; background: transparent;"></svg>
    `)
    const svg = document.querySelector('svg')!
    const prepared = prepareSvgForRasterization(svg, 320, 180, 3)

    expect(prepared.getAttribute('viewBox')).toBe('0 0 320 180')
    expect(prepared.getAttribute('width')).toBe('960')
    expect(prepared.getAttribute('height')).toBe('540')
    expect(prepared.getAttribute('style')).toBe('background: transparent')
  })
})
