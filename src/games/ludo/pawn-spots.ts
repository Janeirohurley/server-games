/**
 * Where the pawns stand on the board, in cells from its middle, as the site draws them
 * (`spotOf` in its `pieces.ts`): the die knocks against them.
 */
type Spot = readonly [x: number, z: number];

/** One arm of each board, by the number of arms; the others are the same, turned. */
const ARMS: Record<number, { ring: readonly Spot[]; home: readonly Spot[] }> = {
  4: {
    ring: [[-6, -1], [-5, -1], [-4, -1], [-3, -1], [-2, -1], [-1, -2], [-1, -3], [-1, -4], [-1, -5], [-1, -6], [-1, -7], [0, -7], [1, -7]],
    home: [[-6, 0], [-5, 0], [-4, 0], [-3, 0], [-2, 0], [-1, 0]],
  },
  6: {
    ring: [[1, -7.862], [1, -6.862], [1, -5.862], [1, -4.862], [1, -3.862], [2.844, -2.797], [3.711, -3.297], [4.577, -3.797], [5.443, -4.297], [6.309, -4.797], [7.175, -5.297], [7.675, -4.431], [8.175, -3.565]],
    home: [[0, -7.862], [0, -6.862], [0, -5.862], [0, -4.862], [0, -3.862], [0, -2.862]],
  },
  8: {
    ring: [[1, -9.2], [1, -8.2], [1, -7.2], [1, -6.2], [1, -5.2], [2.97, -4.384], [3.677, -5.091], [4.384, -5.798], [5.091, -6.505], [5.798, -7.212], [6.505, -7.92], [7.212, -7.212], [7.92, -6.505]],
    home: [[0, -9.2], [0, -8.2], [0, -7.2], [0, -6.2], [0, -5.2], [0, -4.2]],
  },
};

/** The four places of each base, arm after arm: on the drawings they are not always turned alike. */
const BASES: Record<number, readonly (readonly Spot[])[]> = {
  4: [
    [[-5.54, -5.54], [-5.54, -3.46], [-3.46, -5.54], [-3.46, -3.46]],
    [[3.46, -5.54], [3.46, -3.46], [5.54, -5.54], [5.54, -3.46]],
    [[3.46, 3.46], [3.46, 5.54], [5.54, 3.46], [5.54, 5.54]],
    [[-5.54, 3.46], [-5.54, 5.54], [-3.46, 3.46], [-3.46, 5.54]],
  ],
  6: [
    [[4.51, -7.812], [4.941, -6.205], [3.334, -5.775], [2.903, -7.382]],
    [[7.844, -1.176], [9.021, 0], [7.844, 1.176], [6.668, 0]],
    [[3.334, 5.775], [4.941, 6.205], [4.51, 7.812], [2.903, 7.382]],
    [[-3.334, 5.775], [-2.903, 7.382], [-4.51, 7.812], [-4.941, 6.205]],
    [[-7.844, -1.176], [-6.668, 0], [-7.844, 1.176], [-9.021, 0]],
    [[-4.51, -7.812], [-2.903, -7.382], [-3.334, -5.775], [-4.941, -6.205]],
  ],
  8: [
    [[3.977, -9.602], [4.564, -8.186], [3.148, -7.599], [2.561, -9.015]],
    [[8.186, -4.564], [9.602, -3.977], [9.015, -2.561], [7.599, -3.148]],
    [[9.015, 2.561], [9.602, 3.977], [8.186, 4.564], [7.599, 3.148]],
    [[3.148, 7.599], [4.564, 8.186], [3.977, 9.602], [2.561, 9.015]],
    [[-3.148, 7.599], [-2.561, 9.015], [-3.977, 9.602], [-4.564, 8.186]],
    [[-9.015, 2.561], [-7.599, 3.148], [-8.186, 4.564], [-9.602, 3.977]],
    [[-8.186, -4.564], [-7.599, -3.148], [-9.015, -2.561], [-9.602, -3.977]],
    [[-3.977, -9.602], [-2.561, -9.015], [-3.148, -7.599], [-4.564, -8.186]],
  ],
};

/** `arm`: the one of its player, from 0. `position`: -1 in its base. Null once it has arrived. */
export function pawnSpot(arms: number, arm: number, position: number, index: number) {
  if (position < 0) {
    const [x, z] = BASES[arms][arm][index];
    return { x, z };
  }
  const { ring, home } = ARMS[arms];
  const homeStart = arms === 4 ? 51 : arms * ring.length - 1;
  const onRing = position < homeStart;
  const spot = onRing ? ring[position % ring.length] : home[position - homeStart];
  if (!spot) return null;
  const turns = arm + (onRing ? Math.floor(position / ring.length) : 0);
  const angle = (2 * Math.PI * turns) / arms;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  return { x: spot[0] * cos - spot[1] * sin, z: spot[0] * sin + spot[1] * cos };
}
