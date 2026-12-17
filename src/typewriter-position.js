// Source offsets include Markdown punctuation. Rich positions instead count
// structural nodes. Read the immutable CodeMirror state before it is unmounted.
export function sourceCaret(editor) {
  if (editor.kind !== 'source') return null;
  const { doc: source, selection } = editor.view.state;
  const head = selection.main.head;
  return (rich) => {
    const { doc } = rich.view.state;
    const size = doc.content.size;
    if (head === source.length) return { mode: 'rich', anchor: size };
    const markdown = source.toString();
    let cursor = 0, previous = 0, anchor;
    // Match text runs in order, including repeated paragraphs and marked
    // words. Bound each search so a missing run cannot scan the whole file.
    doc.descendants((node, pos) => {
      if (anchor != null) return false;
      if (!node.isText) return;
      const offset = markdown.slice(cursor, cursor + node.text.length + 1024).indexOf(node.text);
      if (offset < 0) return;
      const start = cursor + offset;
      if (head < start) {
        // A caret on a delimiter belongs at the nearer visible boundary.
        anchor = head - cursor < start - head ? previous : pos;
      } else if (head <= start + node.text.length) {
        anchor = pos + head - start;
      }
      previous = pos + node.text.length;
      cursor = start + node.text.length;
    });
    // Normalised text and non-text blocks need not have literal source runs.
    return { mode: 'rich', anchor: anchor ?? Math.round(head / source.length * size) };
  };
}
