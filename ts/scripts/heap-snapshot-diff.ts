/**
 * Two heap snapshots of the same probe configuration, diffed by object group (issue #674; §2.8 of
 * docs/ops/aaas-capacity-baseline.md).
 *
 * The sustained load probe writes a V8 heap snapshot at the very end of a run, after it dropped its own per-turn
 * records, so what a snapshot holds is the replica's own. Two runs of the same configuration at two lengths give two
 * snapshots whose difference is what grew with the number of turns. This tool is the difference: it groups every node
 * of a snapshot by (type, constructor name) and counts it, subtracts the groups of one snapshot from the other, and
 * for any group that grew it says what retains it — the shortest path from the collector's roots, and which groups
 * point at it.
 *
 * It reads two files and writes a report; it starts nothing, calls nothing and needs no dependency.
 *
 * Run: cd ts && npx tsx scripts/heap-snapshot-diff.ts --a <snapshot> --b <snapshot> [--turns-a N] [--turns-b N]
 *        [--top 40] [--path <name>] [--retainers <name>] [--retained <name>] [--split <name>] [--dominators <name>]
 *        [--strings <regex>] [--json <file>]
 *
 * `--a` is the shorter run and `--b` the longer one. With `--turns-a` / `--turns-b` (the served turns of each run)
 * every growing group also gets its marginal per turn. `--path` and `--retainers` name one group of the second
 * snapshot (a substring of its constructor name, or `type:name` to be exact) and print what retains it. `--strings`
 * counts the string nodes of both snapshots whose text matches a regular expression and prints what keeps the
 * shallowest of them alive — the question of whether an identifier a turn made is still in the heap. `--retained`
 * names one group and says how much each snapshot's copy of it retains — its dominator subtree, which is what would
 * be collected with it — and what that subtree is made of, which is how a structure's own size is read off two
 * runs. (Reachability is not enough: one callback reaches the whole heap.) `--split` picks the group inside that
 * subtree whose members are then listed by the node that dominates them directly, which is what says how many of
 * them each holder has. `--dominators` asks the same of any group of the second snapshot without naming a subtree:
 * which nodes dominate its members directly, each with the chain of dominators that keeps it alive.
 *
 * A heap snapshot of a 30 MiB heap is a file of about 20 MB and a longer run's is larger: give the reader room with
 * `NODE_OPTIONS=--max-old-space-size=6144` when the two runs are long.
 *
 * This is a manual instrument for a capacity investigation, not a regression: nothing in `run-all-tests.sh` runs it.
 */

import { readFileSync, writeFileSync } from 'node:fs'

interface RawSnapshot {
  readonly snapshot: { readonly meta: { readonly node_fields: string[]; readonly node_types: string[][]; readonly edge_fields: string[]; readonly edge_types: string[][] } }
  readonly nodes: number[]
  readonly edges: number[]
  readonly strings: string[]
}

/** One snapshot, laid out as typed arrays: the flat rows of the file, plus where each node's edges start. */
class Heap {
  readonly nodeCount: number
  readonly edgeCount: number
  readonly typeNames: readonly string[]
  readonly edgeTypeNames: readonly string[]
  readonly strings: readonly string[]
  readonly type: Uint8Array
  readonly name: Int32Array
  readonly selfSize: Float64Array
  readonly edgeStart: Int32Array
  readonly edgeType: Uint8Array
  readonly edgeName: Int32Array
  readonly edgeTo: Int32Array
  private readonly nf: number
  private readonly ef: number

  constructor(raw: RawSnapshot) {
    const meta = raw.snapshot.meta
    this.nf = meta.node_fields.length
    this.ef = meta.edge_fields.length
    const field = (name: string, fields: readonly string[]): number => {
      const index = fields.indexOf(name)
      if (index < 0) throw new Error(`this snapshot has no ${name} field`)
      return index
    }
    const nType = field('type', meta.node_fields)
    const nName = field('name', meta.node_fields)
    const nSelf = field('self_size', meta.node_fields)
    const nEdges = field('edge_count', meta.node_fields)
    const eType = field('type', meta.edge_fields)
    const eName = field('name_or_index', meta.edge_fields)
    const eTo = field('to_node', meta.edge_fields)
    this.typeNames = meta.node_types[0] ?? []
    this.edgeTypeNames = meta.edge_types[0] ?? []
    this.strings = raw.strings
    this.nodeCount = raw.nodes.length / this.nf
    this.edgeCount = raw.edges.length / this.ef
    this.type = new Uint8Array(this.nodeCount)
    this.name = new Int32Array(this.nodeCount)
    this.selfSize = new Float64Array(this.nodeCount)
    this.edgeStart = new Int32Array(this.nodeCount + 1)
    this.edgeType = new Uint8Array(this.edgeCount)
    this.edgeName = new Int32Array(this.edgeCount)
    this.edgeTo = new Int32Array(this.edgeCount)
    let edge = 0
    for (let node = 0; node < this.nodeCount; node += 1) {
      const at = node * this.nf
      this.type[node] = raw.nodes[at + nType]!
      this.name[node] = raw.nodes[at + nName]!
      this.selfSize[node] = raw.nodes[at + nSelf]!
      this.edgeStart[node] = edge
      const count = raw.nodes[at + nEdges]!
      for (let index = 0; index < count; index += 1, edge += 1) {
        const from = edge * this.ef
        this.edgeType[edge] = raw.edges[from + eType]!
        this.edgeName[edge] = raw.edges[from + eName]!
        const to = raw.edges[from + eTo]!
        if (to % this.nf !== 0) throw new Error(`edge ${edge} points between two nodes`)
        this.edgeTo[edge] = to / this.nf
      }
    }
    this.edgeStart[this.nodeCount] = edge
  }

  typeName(node: number): string { return this.typeNames[this.type[node]!] ?? `type${this.type[node]}` }
  nodeName(node: number): string { return this.strings[this.name[node]!] ?? '' }
  /** How an edge is written in a path: a property or a context slot by name, an element or a hidden slot by index. */
  edgeLabel(edge: number): string {
    const kind = this.edgeTypeNames[this.edgeType[edge]!] ?? 'edge'
    const nameOrIndex = this.edgeName[edge]!
    if (kind === 'element' || kind === 'hidden') return `${kind}[${nameOrIndex}]`
    return `${kind} ${this.strings[nameOrIndex] ?? '?'}`
  }
  /** Whether an edge retains what it points at: a weak or a shortcut edge is not a path anything is kept alive by. */
  retains(edge: number): boolean {
    const kind = this.edgeTypeNames[this.edgeType[edge]!] ?? ''
    return kind !== 'weak' && kind !== 'shortcut'
  }
}

interface Group {
  readonly key: string
  readonly type: string
  readonly name: string
  count: number
  bytes: number
}

const groupKey = (type: string, name: string): string => `${type}:${name}`

function group(heap: Heap): Map<string, Group> {
  const groups = new Map<string, Group>()
  for (let node = 0; node < heap.nodeCount; node += 1) {
    const type = heap.typeName(node)
    const name = heap.nodeName(node)
    const key = groupKey(type, name)
    const entry = groups.get(key)
    if (entry) { entry.count += 1; entry.bytes += heap.selfSize[node]!; continue }
    groups.set(key, { key, type, name, count: 1, bytes: heap.selfSize[node]! })
  }
  return groups
}

function totalsByType(heap: Heap): Map<string, { count: number; bytes: number }> {
  const totals = new Map<string, { count: number; bytes: number }>()
  for (let node = 0; node < heap.nodeCount; node += 1) {
    const type = heap.typeName(node)
    const entry = totals.get(type)
    if (entry) { entry.count += 1; entry.bytes += heap.selfSize[node]!; continue }
    totals.set(type, { count: 1, bytes: heap.selfSize[node]! })
  }
  return totals
}

/** The collector's roots, as a breadth-first walk over every retaining edge: the parent and the edge that reached each node. */
function walk(heap: Heap): { parent: Int32Array; via: Int32Array; depth: Int32Array; reached: number } {
  const parent = new Int32Array(heap.nodeCount).fill(-1)
  const via = new Int32Array(heap.nodeCount).fill(-1)
  const depth = new Int32Array(heap.nodeCount).fill(-1)
  const queue = new Int32Array(heap.nodeCount)
  let head = 0
  let tail = 0
  // Node 0 is the synthetic root every other root hangs off; it has no type of its own in the file's own terms.
  depth[0] = 0
  queue[tail++] = 0
  while (head < tail) {
    const node = queue[head++]!
    for (let edge = heap.edgeStart[node]!; edge < heap.edgeStart[node + 1]!; edge += 1) {
      if (!heap.retains(edge)) continue
      const to = heap.edgeTo[edge]!
      if (depth[to]! >= 0) continue
      depth[to] = depth[node]! + 1
      parent[to] = node
      via[to] = edge
      queue[tail++] = to
    }
  }
  return { parent, via, depth, reached: tail }
}

type Walk = ReturnType<typeof walk>
const walks = new Map<Heap, Walk>()
/** The walk from the roots of a snapshot, computed once per snapshot and only when a question asks for it. */
function walkOf(heap: Heap): Walk {
  const existing = walks.get(heap)
  if (existing) return existing
  const computed = walk(heap)
  walks.set(heap, computed)
  return computed
}

interface DominatorTree {
  readonly idom: Int32Array
  /** The retaining edge by which a node's dominator reaches it, or -1 for the root. */
  readonly idomVia: Int32Array
  readonly retained: Float64Array
  readonly childStart: Int32Array
  readonly childList: Int32Array
}

/**
 * The dominator tree of a snapshot over its retaining edges (Cooper, Harvey and Kennedy's iterative algorithm on a
 * depth-first reverse postorder), with the retained size of every node: a node's retained size is its own size plus
 * everything only it keeps alive, which is what a collector would free with it.
 */
function dominatorTree(heap: Heap): DominatorTree {
  const n = heap.nodeCount
  // A depth-first walk for the postorder, iteratively: a snapshot of a long run has hundreds of thousands of nodes.
  const postorder: number[] = []
  const seen = new Uint8Array(n)
  const stackNode: number[] = [0]
  const stackEdge: number[] = [heap.edgeStart[0]!]
  seen[0] = 1
  while (stackNode.length > 0) {
    const node = stackNode[stackNode.length - 1]!
    const edge = stackEdge[stackEdge.length - 1]!
    if (edge < heap.edgeStart[node + 1]!) {
      stackEdge[stackEdge.length - 1] = edge + 1
      if (!heap.retains(edge)) continue
      const to = heap.edgeTo[edge]!
      if (seen[to] === 1) continue
      seen[to] = 1
      stackNode.push(to)
      stackEdge.push(heap.edgeStart[to]!)
      continue
    }
    postorder.push(node)
    stackNode.pop()
    stackEdge.pop()
  }
  const rpoIndex = new Int32Array(n).fill(-1)
  const rpo = new Int32Array(postorder.length)
  for (let index = 0; index < postorder.length; index += 1) {
    const node = postorder[postorder.length - 1 - index]!
    rpo[index] = node
    rpoIndex[node] = index
  }
  // Predecessors over the same edges, as a compressed sparse row.
  const predStart = new Int32Array(n + 1)
  for (let node = 0; node < n; node += 1) {
    if (rpoIndex[node]! < 0) continue
    for (let edge = heap.edgeStart[node]!; edge < heap.edgeStart[node + 1]!; edge += 1) {
      if (!heap.retains(edge)) continue
      const to = heap.edgeTo[edge]!
      if (rpoIndex[to]! >= 0) predStart[to + 1]! += 1
    }
  }
  for (let node = 0; node < n; node += 1) predStart[node + 1]! += predStart[node]!
  const predList = new Int32Array(predStart[n]!)
  const filled = new Int32Array(n)
  for (let node = 0; node < n; node += 1) {
    if (rpoIndex[node]! < 0) continue
    for (let edge = heap.edgeStart[node]!; edge < heap.edgeStart[node + 1]!; edge += 1) {
      if (!heap.retains(edge)) continue
      const to = heap.edgeTo[edge]!
      if (rpoIndex[to]! < 0) continue
      predList[predStart[to]! + filled[to]!] = node
      filled[to]! += 1
    }
  }
  const idom = new Int32Array(n).fill(-1)
  idom[0] = 0
  const intersect = (x: number, y: number): number => {
    while (x !== y) {
      while (rpoIndex[x]! > rpoIndex[y]!) x = idom[x]!
      while (rpoIndex[y]! > rpoIndex[x]!) y = idom[y]!
    }
    return x
  }
  let changed = true
  while (changed) {
    changed = false
    for (let index = 1; index < rpo.length; index += 1) {
      const node = rpo[index]!
      let next = -1
      for (let at = predStart[node]!; at < predStart[node + 1]!; at += 1) {
        const pred = predList[at]!
        if (idom[pred]! < 0 || pred === node) continue
        next = next < 0 ? pred : intersect(pred, next)
      }
      if (next >= 0 && idom[node] !== next) { idom[node] = next; changed = true }
    }
  }
  // A node's dominator precedes it in the reverse postorder, so one pass backwards adds every subtree up.
  const retained = new Float64Array(n)
  for (let index = 0; index < rpo.length; index += 1) retained[rpo[index]!] = heap.selfSize[rpo[index]!]
  for (let index = rpo.length - 1; index >= 1; index -= 1) {
    const node = rpo[index]!
    retained[idom[node]!]! += retained[node]!
  }
  const childStart = new Int32Array(n + 1)
  for (let index = 1; index < rpo.length; index += 1) childStart[idom[rpo[index]!]! + 1]! += 1
  for (let node = 0; node < n; node += 1) childStart[node + 1]! += childStart[node]!
  const childList = new Int32Array(childStart[n]!)
  const childFilled = new Int32Array(n)
  for (let index = 1; index < rpo.length; index += 1) {
    const node = rpo[index]!
    const parent = idom[node]!
    childList[childStart[parent]! + childFilled[parent]!] = node
    childFilled[parent]! += 1
  }
  const idomVia = new Int32Array(n).fill(-1)
  for (let index = 1; index < rpo.length; index += 1) {
    const node = rpo[index]!
    const parent = idom[node]!
    for (let edge = heap.edgeStart[parent]!; edge < heap.edgeStart[parent + 1]!; edge += 1) {
      if (heap.edgeTo[edge] === node && heap.retains(edge)) { idomVia[node] = edge; break }
    }
  }
  return { idom, idomVia, retained, childStart, childList }
}

/** Every node the given node dominates, itself included. */
function dominatedBy(tree: DominatorTree, node: number): number[] {
  const out: number[] = []
  const stack = [node]
  while (stack.length > 0) {
    const at = stack.pop()!
    out.push(at)
    for (let index = tree.childStart[at]!; index < tree.childStart[at + 1]!; index += 1) stack.push(tree.childList[index]!)
  }
  return out
}

const nodeLabel = (heap: Heap, node: number): string => {
  const type = heap.typeName(node)
  const name = heap.nodeName(node)
  return node === 0 ? '(GC roots)' : `${type} ${name}#${node}`
}

const flagValue = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}
const numberFlag = (name: string): number | undefined => {
  const raw = flagValue(name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`--${name} must be a whole number`)
  return value
}

const pathA = flagValue('a')
const pathB = flagValue('b')
if (pathA === undefined || pathB === undefined) {
  console.error('usage: npx tsx scripts/heap-snapshot-diff.ts --a <snapshot> --b <snapshot> [--turns-a N] [--turns-b N] [--top 40] [--path <name>] [--retainers <name>] [--retained <name>] [--split <name>] [--dominators <name>] [--strings <regex>] [--json <file>]')
  process.exit(2)
}
const turnsA = numberFlag('turns-a')
const turnsB = numberFlag('turns-b')
const top = numberFlag('top') ?? 40
const pathTarget = flagValue('path')
const retainersTarget = flagValue('retainers')
const stringsTarget = flagValue('strings')
const retainedTarget = flagValue('retained')
const dominatorsTarget = flagValue('dominators')
const splitTarget = flagValue('split')
const jsonPath = flagValue('json')

const load = (path: string): Heap => new Heap(JSON.parse(readFileSync(path, 'utf8')) as RawSnapshot)
const heapA = load(pathA)
const heapB = load(pathB)
const groupsA = group(heapA)
const groupsB = group(heapB)
const walkB = walkOf(heapB)

interface Diff {
  readonly key: string
  readonly type: string
  readonly name: string
  readonly countA: number
  readonly countB: number
  readonly bytesA: number
  readonly bytesB: number
  readonly countDelta: number
  readonly bytesDelta: number
  readonly bytesPerTurn: number | null
}

const keys = new Set<string>([...groupsA.keys(), ...groupsB.keys()])
const diffs: Diff[] = []
for (const key of keys) {
  const a = groupsA.get(key)
  const b = groupsB.get(key)
  const countA = a?.count ?? 0
  const countB = b?.count ?? 0
  const bytesA = a?.bytes ?? 0
  const bytesB = b?.bytes ?? 0
  const countDelta = countB - countA
  const bytesDelta = bytesB - bytesA
  const turnDelta = turnsA === undefined || turnsB === undefined ? null : turnsB - turnsA
  diffs.push({
    key, type: (b ?? a)!.type, name: (b ?? a)!.name, countA, countB, bytesA, bytesB, countDelta, bytesDelta,
    bytesPerTurn: turnDelta === null || turnDelta === 0 ? null : Math.round(bytesDelta / turnDelta),
  })
}
diffs.sort((x, y) => Math.abs(y.bytesDelta) - Math.abs(x.bytesDelta))

const sumBytes = (heap: Heap): number => { let total = 0; for (let node = 0; node < heap.nodeCount; node += 1) total += heap.selfSize[node]!; return total }
const bytesA = sumBytes(heapA)
const bytesB = sumBytes(heapB)
const turnDelta = turnsA === undefined || turnsB === undefined ? null : turnsB - turnsA

const mib = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(2)} MiB`
const signed = (value: number): string => (value >= 0 ? `+${value}` : `${value}`)

console.log(`heap snapshot diff`)
console.log(`  a: ${pathA} — ${heapA.nodeCount} nodes, ${heapA.edgeCount} edges, ${mib(bytesA)} of self size`)
console.log(`  b: ${pathB} — ${heapB.nodeCount} nodes, ${heapB.edgeCount} edges, ${mib(bytesB)} of self size`)
console.log(`  difference: ${signed(heapB.nodeCount - heapA.nodeCount)} nodes, ${signed(bytesB - bytesA)} bytes${turnDelta === null ? '' : ` over ${turnDelta} more turns (${((bytesB - bytesA) / turnDelta).toFixed(1)} bytes a turn)`}`)
console.log(`  b reachable from the collector's roots over retaining edges: ${walkB.reached} of ${heapB.nodeCount} nodes`)

console.log(`\nby node type (self size, a → b, difference)`)
const typesA = totalsByType(heapA)
const typesB = totalsByType(heapB)
for (const type of [...new Set([...typesA.keys(), ...typesB.keys()])].sort((x, y) => (typesB.get(y)?.bytes ?? 0) - (typesB.get(x)?.bytes ?? 0))) {
  const a = typesA.get(type) ?? { count: 0, bytes: 0 }
  const b = typesB.get(type) ?? { count: 0, bytes: 0 }
  console.log(`  ${type.padEnd(20)} ${String(a.count).padStart(9)} → ${String(b.count).padStart(9)} nodes  ${mib(a.bytes).padStart(11)} → ${mib(b.bytes).padStart(11)}  ${signed(b.bytes - a.bytes)} bytes`)
}

console.log(`\nthe ${top} groups whose self size moved most (a → b)`)
for (const diff of diffs.slice(0, top)) {
  const perTurn = diff.bytesPerTurn === null ? '' : `, ${signed(diff.bytesPerTurn)} bytes a turn`
  console.log(`  ${diff.key}`.slice(0, 96).padEnd(96) + ` ${String(diff.countA).padStart(8)} → ${String(diff.countB).padStart(8)} nodes  ${signed(diff.bytesDelta).padStart(10)} bytes${perTurn}`)
}

const byCount = [...diffs].filter((diff) => diff.countDelta !== 0).sort((x, y) => Math.abs(y.countDelta) - Math.abs(x.countDelta))
console.log(`\nthe ${top} groups whose number of objects moved most (a → b)`)
for (const diff of byCount.slice(0, top)) {
  const perTurn = turnDelta === null || turnDelta === 0 ? '' : `, ${signed(Number((diff.countDelta / turnDelta).toFixed(3)))} objects a turn`
  console.log(`  ${diff.key}`.slice(0, 96).padEnd(96) + ` ${String(diff.countA).padStart(8)} → ${String(diff.countB).padStart(8)} nodes  ${signed(diff.countDelta).padStart(10)} objects  ${signed(diff.bytesDelta).padStart(10)} bytes${perTurn}`)
}

const growing = diffs.filter((diff) => diff.bytesDelta > 0)
const growingBytes = growing.reduce((sum, diff) => sum + diff.bytesDelta, 0)
const shrinkingBytes = diffs.filter((diff) => diff.bytesDelta < 0).reduce((sum, diff) => sum + diff.bytesDelta, 0)
console.log(`\n${growing.length} groups grew by ${growingBytes} bytes in all, ${diffs.filter((diff) => diff.bytesDelta < 0).length} shrank by ${-shrinkingBytes} bytes; the difference is ${signed(growingBytes + shrinkingBytes)} bytes`)

/** The groups of a snapshot a target names: one exact `type:name` key, or every key that contains the text. */
function groupsOf(heap: Heap, groups: Map<string, Group>, target: string): Array<{ key: string; nodes: number[] }> {
  const exact = groups.has(target)
  const byKey = new Map<string, number[]>()
  for (let node = 0; node < heap.nodeCount; node += 1) {
    const key = groupKey(heap.typeName(node), heap.nodeName(node))
    if (exact ? key === target : key.includes(target)) {
      const list = byKey.get(key)
      if (list) list.push(node)
      else byKey.set(key, [node])
    }
  }
  return [...byKey].map(([key, nodes]) => ({ key, nodes })).sort((x, y) => y.nodes.length - x.nodes.length)
}

const KEYS_SHOWN = 3
const describeKeys = (matched: Array<{ key: string; nodes: number[] }>): string => {
  if (matched.length === 0) return '(nothing matched)'
  const shown = matched.slice(0, KEYS_SHOWN).map((entry) => `${entry.key} (${entry.nodes.length} nodes)`).join(', ')
  return matched.length > KEYS_SHOWN ? `${shown} and ${matched.length - KEYS_SHOWN} more keys — name one exactly as type:name for the rest` : shown
}

function pathTo(heap: Heap, walked: Walk, node: number): string[] {
  const path: string[] = []
  let at = node
  while (at >= 0) {
    const edge = walked.via[at]!
    path.push(edge < 0 ? nodeLabel(heap, at) : `${nodeLabel(heap, at)}  ←${heap.edgeLabel(edge)}—`)
    at = walked.parent[at]!
  }
  return path.reverse()
}

function retainingPath(heap: Heap, groups: Map<string, Group>, target: string): { matched: Array<{ key: string; nodes: number[] }>; paths: Array<{ key: string; node: number; depth: number; path: string[] }> } {
  const matched = groupsOf(heap, groups, target)
  const walked = walkOf(heap)
  const paths: Array<{ key: string; node: number; depth: number; path: string[] }> = []
  for (const entry of matched.slice(0, KEYS_SHOWN)) {
    // The shallowest nodes are the ones a reader can act on: what the shortest chain from the roots to this group is.
    const ordered = [...entry.nodes].sort((x, y) => walked.depth[x]! - walked.depth[y]!)
    for (const node of ordered.slice(0, 2)) paths.push({ key: entry.key, node, depth: walked.depth[node]!, path: pathTo(heap, walked, node) })
  }
  return { matched, paths }
}

function retainers(heap: Heap, groups: Map<string, Group>, target: string): { matched: Array<{ key: string; nodes: number[] }>; referrers: Array<{ key: string; edges: number; nodes: number }>; depth: { min: number; max: number } | null } {
  const matched = groupsOf(heap, groups, target)
  const walked = walkOf(heap)
  const member = new Uint8Array(heap.nodeCount)
  for (const entry of matched) for (const node of entry.nodes) member[node] = 1
  const byReferrer = new Map<string, { edges: number; nodes: Set<number> }>()
  for (let node = 0; node < heap.nodeCount; node += 1) {
    for (let edge = heap.edgeStart[node]!; edge < heap.edgeStart[node + 1]!; edge += 1) {
      if (!heap.retains(edge)) continue
      const to = heap.edgeTo[edge]!
      if (member[to] === 0) continue
      const key = groupKey(heap.typeName(node), heap.nodeName(node))
      const entry = byReferrer.get(key)
      if (entry) { entry.edges += 1; entry.nodes.add(node) } else byReferrer.set(key, { edges: 1, nodes: new Set([node]) })
    }
  }
  const referrers = [...byReferrer].map(([key, entry]) => ({ key, edges: entry.edges, nodes: entry.nodes.size })).sort((x, y) => y.edges - x.edges)
  const depths = matched.flatMap((entry) => entry.nodes.map((node) => walked.depth[node]!)).filter((depth) => depth >= 0)
  return { matched, referrers, depth: depths.length === 0 ? null : { min: Math.min(...depths), max: Math.max(...depths) } }
}

if (pathTarget !== undefined) {
  const { matched, paths } = retainingPath(heapB, groupsB, pathTarget)
  console.log(`\nshortest retaining paths into ${describeKeys(matched)} in b`)
  for (const entry of paths) {
    console.log(`  ${entry.key}: node ${entry.node} at depth ${entry.depth}`)
    for (const step of entry.path) console.log(`    ${step}`)
  }
}

if (retainersTarget !== undefined) {
  const { matched, referrers, depth } = retainers(heapB, groupsB, retainersTarget)
  console.log(`\nwhat points at ${describeKeys(matched)} in b (retaining edges only)`)
  if (depth !== null) console.log(`  depth from the roots: ${depth.min} to ${depth.max}`)
  for (const referrer of referrers.slice(0, 25)) console.log(`  ${referrer.key}`.slice(0, 96).padEnd(96) + ` ${String(referrer.edges).padStart(8)} edges from ${referrer.nodes} nodes`)
}

/** The chain of dominators from the root to a node: what nothing else in the heap keeps alive but this chain. */
function dominatorChain(heap: Heap, tree: DominatorTree, node: number): string[] {
  const chain: string[] = []
  let at = node
  while (chain.length < 24) {
    const edge = tree.idomVia[at]!
    chain.push(edge < 0 ? nodeLabel(heap, at) : `${nodeLabel(heap, at)} ←${heap.edgeLabel(edge)}—`)
    if (at === 0) break
    at = tree.idom[at]!
  }
  return chain.reverse()
}

if (dominatorsTarget !== undefined) {
  const matched = groupsOf(heapB, groupsB, dominatorsTarget)
  const tree = dominatorTree(heapB)
  console.log(`\n${describeKeys(matched)} in b, by the node that dominates it directly`)
  for (const entry of matched.slice(0, KEYS_SHOWN)) {
    const byDominator = new Map<number, { count: number; bytes: number }>()
    for (const member of entry.nodes) {
      const owner = tree.idom[member]!
      const found = byDominator.get(owner)
      if (found) { found.count += 1; found.bytes += heapB.selfSize[member]! } else byDominator.set(owner, { count: 1, bytes: heapB.selfSize[member]! })
    }
    console.log(`  ${entry.key}: ${entry.nodes.length} nodes under ${byDominator.size} dominators`)
    for (const [owner, found] of [...byDominator].sort((x, y) => y[1].count - x[1].count).slice(0, 12)) {
      console.log(`    ${String(found.count).padStart(7)} nodes ${String(found.bytes).padStart(9)} bytes  ${dominatorChain(heapB, tree, owner).join(' ')}`)
    }
  }
}

if (retainedTarget !== undefined) {
  console.log(`\nwhat ${retainedTarget} retains (its dominator subtree over retaining edges: what would be collected with it)`)
  for (const [label, heap, groups] of [['a', heapA, groupsA], ['b', heapB, groupsB]] as const) {
    const matched = groupsOf(heap, groups, retainedTarget)
    const start = matched.flatMap((entry) => entry.nodes)
    if (start.length === 0) { console.log(`  in ${label}: nothing matched`); continue }
    const tree = dominatorTree(heap)
    console.log(`  in ${label}: ${describeKeys(matched)}`)
    for (const node of start.slice(0, 3)) {
      const subtree = dominatedBy(tree, node)
      const byGroup = new Map<string, { count: number; bytes: number }>()
      for (const member of subtree) {
        const key = groupKey(heap.typeName(member), heap.nodeName(member))
        const entry = byGroup.get(key)
        if (entry) { entry.count += 1; entry.bytes += heap.selfSize[member]! } else byGroup.set(key, { count: 1, bytes: heap.selfSize[member]! })
      }
      console.log(`    node ${node}: retains ${tree.retained[node]} bytes over ${subtree.length} nodes`)
      for (const [key, entry] of [...byGroup].sort((x, y) => y[1].bytes - x[1].bytes).slice(0, 12)) {
        console.log(`      ${key}`.slice(0, 96).padEnd(96) + ` ${String(entry.count).padStart(8)} nodes ${String(entry.bytes).padStart(10)} bytes`)
      }
      // What hangs a group off the subtree: the nodes that directly dominate its members, largest first.
      const splitKey = splitTarget ?? [...byGroup].sort((x, y) => y[1].count - x[1].count)[0]?.[0]
      if (splitKey === undefined) continue
      const byDominator = new Map<number, { count: number; bytes: number }>()
      for (const member of subtree) {
        if (groupKey(heap.typeName(member), heap.nodeName(member)) !== splitKey) continue
        const owner = tree.idom[member]!
        const entry = byDominator.get(owner)
        if (entry) { entry.count += 1; entry.bytes += heap.selfSize[member]! } else byDominator.set(owner, { count: 1, bytes: heap.selfSize[member]! })
      }
      console.log(`      ${splitKey} by the node that dominates it directly (${byDominator.size} such nodes)`)
      for (const [owner, entry] of [...byDominator].sort((x, y) => y[1].count - x[1].count).slice(0, 12)) {
        const chain: string[] = []
        let at = owner
        while (at !== node && chain.length < 24) {
          const edge = tree.idomVia[at]!
          chain.push(edge < 0 ? nodeLabel(heap, at) : `${nodeLabel(heap, at)} ←${heap.edgeLabel(edge)}—`)
          at = tree.idom[at]!
        }
        chain.push(nodeLabel(heap, node))
        console.log(`        ${String(entry.count).padStart(7)} nodes ${String(entry.bytes).padStart(9)} bytes  ${chain.reverse().join(' ')}`)
      }
    }
  }
}

if (stringsTarget !== undefined) {
  const pattern = new RegExp(stringsTarget)
  console.log(`\nstrings whose text matches /${stringsTarget}/`)
  for (const [label, heap] of [['a', heapA], ['b', heapB]] as const) {
    const nodes: number[] = []
    let bytes = 0
    for (let node = 0; node < heap.nodeCount; node += 1) {
      const type = heap.typeName(node)
      if (type !== 'string' && type !== 'concatenated string' && type !== 'sliced string') continue
      if (!pattern.test(heap.nodeName(node))) continue
      nodes.push(node)
      bytes += heap.selfSize[node]!
    }
    console.log(`  in ${label}: ${nodes.length} nodes, ${bytes} bytes`)
    for (const node of nodes.slice(0, 5)) console.log(`    ${heap.typeName(node)} ${JSON.stringify(heap.nodeName(node).slice(0, 120))}`)
    if (label !== 'b' || nodes.length === 0) continue
    const walked = walkOf(heap)
    const shallow = [...nodes].sort((x, y) => walked.depth[x]! - walked.depth[y]!).slice(0, 2)
    for (const node of shallow) {
      console.log(`    shortest path to node ${node} at depth ${walked.depth[node]}`)
      for (const step of pathTo(heap, walked, node)) console.log(`      ${step}`)
    }
  }
}

if (jsonPath !== undefined) {
  writeFileSync(jsonPath, `${JSON.stringify({
    a: { path: pathA, nodes: heapA.nodeCount, edges: heapA.edgeCount, bytes: bytesA, turns: turnsA ?? null },
    b: { path: pathB, nodes: heapB.nodeCount, edges: heapB.edgeCount, bytes: bytesB, turns: turnsB ?? null, reachedFromRoots: walkB.reached },
    byType: Object.fromEntries([...new Set([...typesA.keys(), ...typesB.keys()])].map((type) => [type, { a: typesA.get(type) ?? { count: 0, bytes: 0 }, b: typesB.get(type) ?? { count: 0, bytes: 0 } }])),
    groups: diffs,
  }, null, 2)}\n`, 'utf8')
  console.log(`\nreport: ${jsonPath}`)
}
