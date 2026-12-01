/**
 * normalizeMathMarkdown.ts —— 修复模型在 JSON 中输出的非标准 LaTeX 公式与转义乱码，
 * 统一转换为 remark-math + rehype-katex 可稳定渲染的 $...$ / $$...$$ 语法。
 */

const MATH_ENV_RE =
  /\\begin\{(bmatrix|pmatrix|vmatrix|Bmatrix|Vmatrix|matrix|smallmatrix|cases|aligned|align\*?|array)\}([\s\S]*?)\\end\{\1\}/g;

const BARE_MATRIX_BRACKET_RE =
  /\[\s*([^\[\]]*?\\begin\{(?:bmatrix|pmatrix|vmatrix|matrix|cases|aligned)\}[\s\S]*?\\end\{(?:bmatrix|pmatrix|vmatrix|matrix|cases|aligned)\}[^\[\]]*?)\s*\]/g;

export function normalizeMathMarkdown(raw: string): string {
  if (!raw) return raw;
  let text = raw
    // 1. 还原 JSON 未双写反斜杠导致的控制字符（\b, \f, \r, \t）
    .replace(/\x08/g, '\\b')
    .replace(/\x0c/g, '\\f')
    .replace(/\r(?=(?:ight\b|ho\b|angle\b|m\b))/g, '\\r')
    .replace(/\t(?=(?:ext\{|imes\b|heta\b|au\b|an\b|o\b|op\b|riangle\b))/g, '\\t');

  // 2. 转换 \[...\] 与 \(...\) 为 $$...$$ 和 $...$
  text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `\n$$\n${body.trim()}\n$$\n`);
  text = text.replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$${body.trim()}$`);

  // 3. 修复 \[ 被吞成 [ 的块级矩阵公式
  text = text.replace(BARE_MATRIX_BRACKET_RE, (_m, body: string) => `\n$$\n${body.trim()}\n$$\n`);

  // 4. 修复矩阵/分段/对齐环境内部被吞成单反斜杠的换行（如 a&b\0&1 -> a&b\\0&1）
  text = text.replace(MATH_ENV_RE, (_m, env: string, body: string) => {
    const fixedBody = body.replace(/(?<!\\)\\(?![\\a-zA-Z])/g, '\\\\');
    return `\\begin{${env}}${fixedBody}\\end{${env}}`;
  });

  // 5. 修复包含 LaTeX 命令但 \( \) 被吞成 ( ) 的行内片段（如 (A\cdot v = b)）
  text = text.replace(
    /(?<![$\\])\(([^()\n]*\\(?:cdot|times|frac|vec|mathbf|mathbb|alpha|beta|gamma|theta|lambda|sigma|sum|int|sqrt|le|ge|ne|approx|to|rightarrow)[^()\n]*)\)(?!\$)/g,
    (_m, body: string) => `$${body.trim()}$`,
  );

  return text;
}
