import L from "leaflet";
import { isEdgeBlocked } from "./blockUtils";
/* --------- helpers --------- */

const edgeWeightFromFeature = (f) => {
  // supports: weight, cost_m
  const w = Number(f.properties?.weight);
  if (Number.isFinite(w) && w > 0) return w;

  const c = Number(f.properties?.cost_m);
  if (Number.isFinite(c) && c > 0) return c;

  // fallback compute from geometry coords
  const coords = f.geometry.coordinates.map((c) => [c[1], c[0]]);
  let dist = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    dist += L.latLng(coords[i]).distanceTo(L.latLng(coords[i + 1]));
  }
  return dist;
};

const buildAdj = (geojson, blockedEdges = new Set()) => {

  const adj = new Map();

  geojson.features
  .filter(f => f.geometry?.type === "LineString")
  .forEach(f => {

    const u = String(f.properties?.u);
    const v = String(f.properties?.v);

    if (!u || !v) return;
    // --- ADD THIS BLOCK ---
      const key = `${u}-${v}`;
      const reverse = `${v}-${u}`;
      // If the road is blocked, we skip it entirely so Dijkstra can't use it
      if (blockedEdges.has(key) || blockedEdges.has(reverse)) {
        return; 
      }
      // ----------------------

    const coords = f.geometry.coordinates.map(c => [c[1], c[0]]);
    const weight = edgeWeightFromFeature(f);

    if (!adj.has(u)) adj.set(u, []);
    if (!adj.has(v)) adj.set(v, []);

    adj.get(u).push({ to: v, weight, coords });
    adj.get(v).push({ to: u, weight, coords: [...coords].reverse() });

  });

  return adj;
};

// Dijkstra: returns {distance, nodePath, coords}
const dijkstraPath = (start, end, adj) => {
  if (start === end) return { distance: 0, nodePath: [start], coords: [] };

  const dist = new Map();
  const prev = new Map(); // node -> {from, edge}
  const pq = [];

  dist.set(start, 0);
  pq.push({ node: start, dist: 0 });

  while (pq.length) {
    pq.sort((a, b) => a.dist - b.dist);
    const { node } = pq.shift();

    if (node === end) break;

    const currDist = dist.get(node);
    for (const edge of adj.get(node) || []) {
      const alt = currDist + edge.weight;
      if (alt < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, alt);
        prev.set(edge.to, { from: node, edge });
        pq.push({ node: edge.to, dist: alt });
      }
    }
  }

  if (!dist.has(end)) return null;

  // reconstruct
  const nodePath = [end];
  const coordSegments = [];
  let curr = end;

  while (curr !== start) {
    const step = prev.get(curr);
    if (!step) return null;
    coordSegments.unshift(step.edge.coords);
    curr = step.from;
    nodePath.unshift(curr);
  }

  const coords = coordSegments.flat();
  return { distance: dist.get(end), nodePath, coords };
};

// Dijkstra from one source to all poles (but we also store prev so we can reconstruct quickly)
const dijkstraAll = (start, adj) => {
  const dist = new Map();
  const prev = new Map();
  const pq = [];

  dist.set(start, 0);
  pq.push({ node: start, dist: 0 });

  while (pq.length) {
    pq.sort((a, b) => a.dist - b.dist);
    const { node } = pq.shift();

    const currDist = dist.get(node);
    for (const edge of adj.get(node) || []) {
      const alt = currDist + edge.weight;
      if (alt < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, alt);
        prev.set(edge.to, { from: node, edge });
        pq.push({ node: edge.to, dist: alt });
      }
    }
  }

  return { dist, prev };
};

const reconstructPathFromPrev = (start, end, prev) => {
  if (start === end) {
    return { nodePath: [start], coords: [], steps: [] };
  }

  const nodePath = [end];
  const coordSegments = [];
  const steps = [];
  let curr = end;

  while (curr !== start) {
    const step = prev.get(curr);
    if (!step) return null;
    coordSegments.unshift(step.edge.coords);
    steps.unshift({
      from: step.from,
      to: curr,
      coords: step.edge.coords,
      distance: step.edge.weight,
    });
    curr = step.from;
    nodePath.unshift(curr);
  }

  return { nodePath, coords: coordSegments.flat(), steps };
};

const isPoleId = (id) => {
  // pole ids in your data are numeric strings like "1", "34" (NOT "I3")
  return /^\d+$/.test(String(id));
};

const getPoles = (blockGraph) => {
  const poles = blockGraph.features
    .filter((f) => f.geometry?.type === "Point" && f.properties?.type === "pole")
    .map((f) => String(f.properties?.id))
    .filter(isPoleId);

  // Keep stable ordering but we’ll try all starts anyway
  poles.sort((a, b) => Number(a) - Number(b));
  return poles;
};

/* --------- Open TSP heuristics --------- */

// nearest neighbor order using poleDist(a,b)
const nearestNeighborOrder = (startPole, poles, poleDist) => {
  const unvisited = new Set(poles);
  unvisited.delete(startPole);

  const order = [startPole];
  let curr = startPole;

  while (unvisited.size) {
    let best = null;
    let bestD = Infinity;

    for (const cand of unvisited) {
      const d = poleDist(curr, cand);
      if (d < bestD) {
        bestD = d;
        best = cand;
      }
    }

    if (best == null || !Number.isFinite(bestD)) return null;
    order.push(best);
    unvisited.delete(best);
    curr = best;
  }

  return order;
};

// open-path distance (no return)
const orderDistance = (order, poleDist) => {
  let sum = 0;
  for (let i = 0; i < order.length - 1; i++) {
    const d = poleDist(order[i], order[i + 1]);
    if (!Number.isFinite(d)) return Infinity;
    sum += d;
  }
  return sum;
};

// 2-opt for open path: reverse segments to reduce length
const twoOptOpen = (order, poleDist) => {
  let best = order.slice();
  let bestCost = orderDistance(best, poleDist);
  let improved = true;

  while (improved) {
    improved = false;

    for (let i = 1; i < best.length - 2; i++) {
      for (let k = i + 1; k < best.length - 1; k++) {
        const candidate = best.slice();
        // reverse segment [i..k]
        const segment = candidate.slice(i, k + 1).reverse();
        candidate.splice(i, k - i + 1, ...segment);

        const candCost = orderDistance(candidate, poleDist);
        if (candCost < bestCost) {
          best = candidate;
          bestCost = candCost;
          improved = true;
        }
      }
    }
  }

  return best;
};

/* --------- MAIN: drop-in replacement --------- */

export const runBlockDijkstra = (blockGraph, blockedEdges = new Set()) => {
  if (!blockGraph) return null;

  const adj = buildAdj(blockGraph, blockedEdges);
  const poles = getPoles(blockGraph);
  if (poles.length < 2) return null;

  // Precompute all-pairs distances between poles using Dijkstra from each pole once
  const allFrom = new Map(); // pole -> { dist, prev }
  for (const p of poles) {
    allFrom.set(p, dijkstraAll(p, adj));
  }

  const poleDist = (a, b) => allFrom.get(a)?.dist.get(b);

  // Try ALL starts, pick best
  let bestOrder = null;
  let bestCost = Infinity;

  for (const start of poles) {
    const nn = nearestNeighborOrder(start, poles, poleDist);
    if (!nn) continue;

    const improved = twoOptOpen(nn, poleDist);
    const cost = orderDistance(improved, poleDist);

    if (cost < bestCost) {
      bestCost = cost;
      bestOrder = improved;
    }
  }

  if (!bestOrder || !Number.isFinite(bestCost)) return null;

  const pointLookup = new Map(
    blockGraph.features
      .filter((f) => f.geometry?.type === "Point" && f.properties?.id != null)
      .map((f) => [
        String(f.properties.id),
        {
          coord: [f.geometry.coordinates[1], f.geometry.coordinates[0]],
          type: f.properties?.type,
        },
      ])
  );

  // Expand pole order into actual node path using stored prev maps (includes intersections)
  let totalDistance = 0;
  const fullCoords = [];
  const nodeSequence = [];
  const pathSteps = [];
  const nodeVisits = [];

  const pushNodeVisit = (id, cumulativeDistance, fallbackCoord = null) => {
    const existing = pointLookup.get(String(id));
    const coord = existing?.coord || fallbackCoord;
    nodeVisits.push({
      id: String(id),
      coord,
      type: existing?.type || null,
      cumulativeDistance,
    });
  };

  for (let i = 0; i < bestOrder.length - 1; i++) {
    const a = bestOrder[i];
    const b = bestOrder[i + 1];

    const { dist, prev } = allFrom.get(a);
    const d = dist.get(b);
    if (!Number.isFinite(d)) return null;

    const recon = reconstructPathFromPrev(a, b, prev);
    if (!recon) return null;

    totalDistance += d;

    // merge node ids
    if (nodeSequence.length === 0) {
      nodeSequence.push(...recon.nodePath);
    } else {
      nodeSequence.push(...recon.nodePath.slice(1));
    }

    // merge coords (avoid duplicate point at joins)
    if (fullCoords.length === 0) {
      fullCoords.push(...recon.coords);
    } else if (recon.coords.length) {
      fullCoords.push(...recon.coords.slice(1));
    }

    for (const step of recon.steps) {
      pathSteps.push(step);
    }
  }

  if (nodeSequence.length > 0) {
    pushNodeVisit(nodeSequence[0], 0, fullCoords[0] || null);
  }

  let cumulativeDistance = 0;
  for (const step of pathSteps) {
    cumulativeDistance += step.distance;
    const fallbackCoord = step.coords?.[step.coords.length - 1] || null;
    pushNodeVisit(step.to, cumulativeDistance, fallbackCoord);
  }

  return {
    poleOrder: bestOrder,       // only poles
    nodeSequence,              // poles + intersections
    coords: fullCoords,        // for Polyline
    pathSteps,
    nodeVisits,
    distance: totalDistance,
  };
};
