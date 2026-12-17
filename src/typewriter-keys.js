import { deleteCharBackward, insertNewlineAndIndent } from '@codemirror/commands';
import { findClusterBreak } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const letters = (row) => [...row].map((letter) => 'Key' + letter);
const rows = [
  [...'1234567890'].map((n) => 'Digit' + n).concat('Minus', 'Equal'),
  [...letters('QWERTYUIOP'), 'BracketLeft', 'Backspace'],
  ['Enter', ...letters('ASDFGHJKL'), 'Semicolon', 'Quote'],
  ['ShiftLeft', ...letters('ZXCVBNM'), 'Comma', 'Period', 'Slash', 'ShiftRight'],
  ['Space'],
];

// Coordinates of each cap including its brass rim, in the 1840 × 1140 photographs.
// The two finishes have different key spacing and a different bottom-row offset.
const positions = {
  green: [
    [589, 415, 518, 621, 723, 825, 927, 1029, 1131, 1233, 1335, 1437, 1541],
    [690, 459, 563, 666, 770, 873, 977, 1080, 1183, 1287, 1391, 1495, 1600],
    [784, 373, 478, 583, 687, 792, 896, 1001, 1105, 1210, 1315, 1421, 1527],
    [884, 350, 518, 626, 733, 840, 947, 1055, 1163, 1270, 1379, 1487, 1630],
    [993, 988],
  ],
  crimson: [
    [590, 402, 508, 614, 718, 823, 928, 1032, 1137, 1242, 1346, 1451, 1558],
    [693, 446, 553, 660, 766, 872, 978, 1084, 1191, 1297, 1404, 1511, 1618],
    [788, 358, 466, 581, 681, 789, 896, 1003, 1111, 1218, 1327, 1434, 1544],
    [895, 351, 501, 614, 725, 836, 946, 1056, 1167, 1277, 1388, 1500, 1643],
    [998, 990],
  ],
};

// Shift follows the legends of the vintage keys, e.g. * on the minus key.
const symbols = {
  Digit1: '1!', Digit2: '2"', Digit3: '3#', Digit4: '4$', Digit5: '5%',
  Digit6: '6—', Digit7: '7&', Digit8: "8'", Digit9: '9(', Digit0: '0)',
  Minus: '-*', Equal: '=+', BracketLeft: '[{', Semicolon: ';:', Quote: "'@",
  Comma: ',<', Period: '.>', Slash: '/?', Space: '  ',
};
const names = { Enter: '回车', Backspace: '退格', ShiftLeft: '左 Shift', ShiftRight: '右 Shift', Space: '空格' };

export function keyLayout(finish) {
  const red = finish === 'crimson';
  const rowsPx = red ? positions.crimson : positions.green;
  return rows.flatMap((row, i) => row.map((code, j) => {
    const isShift = code.startsWith('Shift');
    const x = rowsPx[i][j + 1];
    const y = isShift ? (red ? 897 : 894) : rowsPx[i][0];
    const w = code === 'Space' ? (red ? 950 : 940) : isShift ? 110 : 84 + 2 * i + (red ? 2 : 0);
    const h = isShift ? 86 : 68 + 2 * i;
    const label = names[code] ?? symbols[code]?.[0] ?? code.slice(3);
    return { code, label, x: x * 100 / 1840, y: y * 100 / 1140, w: w * 100 / 1840, h: h * 100 / 1140 };
  }));
}

function typeCodeBlock(view, code, text) {
  if (!view || view.composing || view.state.readOnly) return false;
  if (code === 'Backspace') return deleteCharBackward(view);
  if (code === 'Enter') return insertNewlineAndIndent(view);
  view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.type', scrollIntoView: true });
  return true;
}

function typeRich(view, code, shift, text) {
  const { state } = view;
  const { from, to, $from } = state.selection;
  // Give Markdown rules, list continuation, and paragraph joins the same priority as real typing.
  if (text) {
    const insert = () => state.tr.insertText(text).scrollIntoView();
    if (!view.someProp('handleTextInput', (fn) => fn(view, from, to, text, insert))) view.dispatch(insert());
    return true;
  }
  const event = new KeyboardEvent('keydown', { code, key: code, shiftKey: shift });
  if (view.someProp('handleKeyDown', (fn) => fn(view, event))) return true;
  // Ordinary within-line deletion is normally the browser's job. Delete a whole grapheme.
  if (code !== 'Backspace' || from !== to || !$from.parent.inlineContent) return false;
  const before = $from.nodeBefore;
  if (!before) return false;
  const length = before.isText ? before.text.length - findClusterBreak(before.text, before.text.length, false) : before.nodeSize;
  view.dispatch(state.tr.delete(from - length, from).scrollIntoView());
  return true;
}

export function typeKey(editor, code, shift = false) {
  const view = editor?.view;
  if (!view || view.composing || view.isDestroyed) return false;
  const text = /^Key[A-Z]$/.test(code) ? (shift ? code[3] : code[3].toLowerCase()) : symbols[code]?.[shift ? 1 : 0];
  if (!text && code !== 'Backspace' && code !== 'Enter') return false;
  if (editor.kind !== 'rich' || !view.editable) return false;
  const focused = view.dom.ownerDocument.activeElement;
  if (view.dom.contains(focused) && focused.closest('.cm-content')) {
    return typeCodeBlock(EditorView.findFromDOM(focused), code, text);
  }
  return typeRich(view, code, shift, text);
}
