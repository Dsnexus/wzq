// 五子棋规则（服务端与浏览器共用，零依赖）
export const SIZE = 15;
export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;

export function createBoard() {
  return new Uint8Array(SIZE * SIZE);
}

export function inBounds(r, c) {
  return Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < SIZE && c >= 0 && c < SIZE;
}

export function opponent(color) {
  return color === BLACK ? WHITE : BLACK;
}

const DIRECTIONS = [
  [0, 1],
  [1, 0],
  [1, 1],
  [1, -1],
];

/**
 * 落子后检查是否连成五子。
 * 返回连线上的全部格子（按顺序，可能超过 5 个），否则返回 null。
 */
export function findWinLine(board, r, c) {
  const color = board[r * SIZE + c];
  if (!color) return null;
  for (const [dr, dc] of DIRECTIONS) {
    const cells = [[r, c]];
    for (const sign of [1, -1]) {
      let rr = r + dr * sign;
      let cc = c + dc * sign;
      while (
        rr >= 0 && rr < SIZE && cc >= 0 && cc < SIZE &&
        board[rr * SIZE + cc] === color
      ) {
        if (sign === 1) cells.push([rr, cc]);
        else cells.unshift([rr, cc]);
        rr += dr * sign;
        cc += dc * sign;
      }
    }
    if (cells.length >= 5) return cells;
  }
  return null;
}
