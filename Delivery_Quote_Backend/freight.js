'use strict';

const VAN = 'cargo_van_high_roof';
function orientations([x, y, z], position) {
  const upright = [
    [x, y, z],
    [y, x, z],
  ];
  if (position === 'upright' || position === 'flat') return upright;
  if (position !== 'any') throw new Error('Choose a valid package orientation.');
  return [...upright, [x, z, y], [y, z, x], [z, x, y], [z, y, x]];
}

// Returns true for a non-overlapping layout, false when the search finished
// without one, and null when the step budget ran out first (inconclusive).
// Each shelf must fit fully on its supporting box.
function pack(items, space) {
  let budget = 6000;
  const fits = visit(0, [space]);
  return fits || budget >= 0 ? fits : null;
  function visit(i, free) {
    if (i === items.length) return true;
    const item = items[i];
    for (const d of item.options) {
      for (const [j, slot] of free.entries()) {
        if (--budget < 0) return false;
        if (d.some((v, k) => v > slot[k]) || (item.floor && slot[3])) continue;
        const [x, y, z] = d,
          [l, w, h, raised] = slot;
        for (const split of [
          [
            [l - x, w, h, raised],
            [x, w - y, h, raised],
          ],
          [
            [l - x, y, h, raised],
            [l, w - y, h, raised],
          ],
        ]) {
          const next = free.filter((_, k) => k !== j).concat(split);
          if (!item.floor) next.push([x, y, h - z, true]);
          if (
            visit(
              i + 1,
              next.filter((box) => box.slice(0, 3).every((v) => v > 0)),
            )
          )
            return true;
        }
      }
    }
    return false;
  }
}

function classify(packages, profile, policy, fragile) {
  if (!policy.vanApproved)
    throw new Error('Van clearance needs dispatch verification. Contact dispatch.');
  const maxVolume = policy.tiers.at(-1)[4];
  if (profile.totalWeight > policy.payload || profile.totalVolumeCubicFeet > maxVolume)
    throw new Error('Shipment exceeds the available van capacity.');
  let minimum = 0;
  const items = [];
  for (const p of packages) {
    if (items.length + Number(p.qty) > 64) throw new Error('Large quantities require dispatch review.');
    const dims = [p.length, p.width, p.height].map((x) => Number(x) * (p.unit === 'feet' ? 12 : 1));
    const [long, wide] = [...dims].sort((a, b) => b - a);
    const panel =
      p.rigid ||
      /\b(signs?|panels?|boards?|mirrors?|plywood|glass|artwork|doors?)\b/i.test(p.desc) ||
      (wide >= 36 && Math.min(...dims) <= 2);
    const pallet = p.palletized || /\b(pallets?|skids?)\b/i.test(p.desc);
    if (pallet && !p.equipment)
      throw new Error('Confirm pallet equipment at both ends or contact dispatch.');
    if (pallet || (panel && (long >= 72 || wide >= 48))) minimum = 3;
    const position = p.position || 'any';
    if (pallet && position === 'flat') throw new Error('Choose upright for a loaded pallet.');
    const options = orientations(dims, pallet ? 'upright' : position).filter(
      ([l, w, h]) =>
        l <= policy.van[0] &&
        w <= Math.min(policy.door[0], policy.van[1]) &&
        h <= Math.min(policy.door[1], policy.van[2]),
    );
    if (!options.length)
      throw new Error('Package exceeds the usable cargo or door dimensions. Contact dispatch.');
    const floor = Boolean(pallet || fragile || p.noStack || panel);
    for (let n = 0; n < p.qty; n++) items.push({ options, floor, long });
  }
  items.sort((a, b) => Number(b.floor) - Number(a.floor) || b.long - a.long);
  if (!pack(items, policy.van)) throw new Error('Combined package fit needs dispatch review.');
  // Never charge a higher tier only because the search ran out of steps on a
  // cheaper one: an inconclusive result goes to dispatch review instead.
  for (const [i, tier] of policy.tiers.entries()) {
    const [, , , weight, volume, ...size] = tier;
    if (i < minimum || profile.totalWeight > weight || profile.totalVolumeCubicFeet > volume)
      continue;
    const fits = pack(items, size);
    if (fits) return tier;
    if (fits === null) throw new Error('Shipment class needs dispatch review.');
  }
  throw new Error('Shipment requires a custom quote.');
}
module.exports = { VAN, classify, pack };
