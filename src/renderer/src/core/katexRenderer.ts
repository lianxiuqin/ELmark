export type KatexRenderResult =
  | { ok: true; html: string }
  | { ok: false; error: string };

type KatexModule = typeof import('katex');

let katexLoader: Promise<KatexModule> | null = null;
let katexCssLoaded = false;

async function loadKatex(): Promise<KatexModule> {
  if (!katexLoader) {
    katexLoader = Promise.all([
      import('katex'),
      katexCssLoaded
        ? Promise.resolve()
        // @ts-expect-error Vite bundles the KaTeX stylesheet and fonts into its own chunk
        : import('katex/dist/katex.min.css')
            .then(() => {
              katexCssLoaded = true;
            })
            .catch(() => {
              // Ignore CSS import issues in headless/non-CSS test environments.
            }),
    ]).then(([mod]) => {
      const resolved = (mod as unknown as { default?: KatexModule }).default ?? mod;
      return resolved;
    });
  }
  return katexLoader;
}

function formatKatexError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  const text = String(error ?? '').trim();
  return text.length > 0 ? text : 'KaTeX 公式渲染失败';
}

/**
 * Lazily loads KaTeX + stylesheet on first call and renders TeX in safe mode
 * (`throwOnError: false`, `trust: false`). Never throws.
 */
export async function renderKatex(
  tex: string,
  displayMode: boolean,
): Promise<KatexRenderResult> {
  if (!tex || tex.trim().length === 0) {
    return { ok: false, error: '公式内容为空' };
  }

  try {
    const katex = await loadKatex();
    const html = katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: false,
      output: 'htmlAndMathml',
    });
    return { ok: true, html };
  } catch (error) {
    return { ok: false, error: formatKatexError(error) };
  }
}
