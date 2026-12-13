/**
 * A persistent string-keyed map for pure folds: a hash array mapped trie.
 *
 * `set` returns a new map and leaves this one unchanged. It copies only the
 * nodes on the path from the root to the key (about log32(n) nodes of at most
 * 32 slots each) and shares every other node with the previous version, so a
 * fold can keep many versions alive without copying the whole map per insert.
 * Nodes are never mutated after they are built, which also makes one empty
 * value safe to share between initial states.
 *
 * Reads follow `ReadonlyMap`, iteration included: entries come out in first
 * insertion order, and setting an existing key keeps its position, as `Map`
 * does. Ordered iteration sorts the entries, so it costs O(n log n); lookups
 * and inserts do not.
 */

const BITS = 5;
const MASK = 0b1_1111;

// Nodes carry no kind tag and leaves no hash: with pointer compression a
// 32-bit hash is usually a boxed number, so a leaf keeps only what it must.
interface Leaf<V> {
  readonly key: string;
  readonly value: V;
  /** First insertion order of the key, for `Map`-ordered iteration. */
  readonly order: number;
}

/** Keys whose whole 32-bit hashes are equal. */
interface Collision<V> {
  readonly hash: number;
  readonly leaves: readonly Leaf<V>[];
}

interface Branch<V> {
  /** Bit i is set when slot i is present; `children` holds present slots in order. */
  readonly bitmap: number;
  readonly children: readonly Node<V>[];
}

type Node<V> = Leaf<V> | Collision<V> | Branch<V>;

const emptyBranch: Branch<never> = { bitmap: 0, children: [] };

/** FNV-1a over the key's characters, then the murmur3 finalizer so close ids spread over every 5-bit level. Exported for tests that need colliding keys. */
export function hashOf(key: string): number {
  let hash = 0x81_1C_9D_C5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ (key.codePointAt(index) ?? 0), 0x01_00_01_93);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85_EB_CA_6B);
  hash = Math.imul(hash ^ (hash >>> 13), 0xC2_B2_AE_35);
  return (hash ^ (hash >>> 16)) >>> 0;
}

function bitCount(value: number): number {
  const pairs = value - ((value >>> 1) & 0x55_55_55_55);
  const nibbles = (pairs & 0x33_33_33_33) + ((pairs >>> 2) & 0x33_33_33_33);
  return Math.imul((nibbles + (nibbles >>> 4)) & 0x0F_0F_0F_0F, 0x01_01_01_01) >>> 24;
}

function slotBit(hash: number, shift: number): number {
  return 1 << ((hash >>> shift) & MASK);
}

function find<V>(root: Branch<V>, hash: number, key: string): Leaf<V> | undefined {
  let node: Node<V> | undefined = root;
  let shift = 0;
  while (node !== undefined && "bitmap" in node) {
    const bit = slotBit(hash, shift);
    node = (node.bitmap & bit) === 0 ? undefined : node.children[bitCount(node.bitmap & (bit - 1))];
    shift += BITS;
  }
  if (node !== undefined && "leaves" in node) {
    return node.leaves.find((leaf) => leaf.key === key);
  }
  return node?.key === key ? node : undefined;
}

/** One node holding both `existing` and `leaf`, whose keys differ; `shift` is the level they now share. */
function split<V>(existing: Leaf<V> | Collision<V>, leaf: Leaf<V>, hash: number, shift: number): Node<V> {
  const existingHash = "leaves" in existing ? existing.hash : hashOf(existing.key);
  if (existingHash === hash) {
    return { hash, leaves: "leaves" in existing ? [...existing.leaves, leaf] : [existing, leaf] };
  }
  // Different hashes differ in some bit below 32, so this recursion stops by shift 30.
  const existingBit = slotBit(existingHash, shift);
  const leafBit = slotBit(hash, shift);
  if (existingBit === leafBit) {
    return { bitmap: existingBit, children: [split(existing, leaf, hash, shift + BITS)] };
  }
  return { bitmap: existingBit | leafBit, children: (existingBit >>> 0) < (leafBit >>> 0) ? [existing, leaf] : [leaf, existing] };
}

function insert<V>(node: Node<V>, leaf: Leaf<V>, hash: number, shift: number): Node<V> {
  if ("bitmap" in node) {
    return insertInBranch(node, leaf, hash, shift);
  }
  if (!("leaves" in node)) {
    return node.key === leaf.key ? leaf : split(node, leaf, hash, shift);
  }
  if (node.hash !== hash) {
    return split(node, leaf, hash, shift);
  }
  const index = node.leaves.findIndex((entry) => entry.key === leaf.key);
  return { hash, leaves: index === -1 ? [...node.leaves, leaf] : node.leaves.with(index, leaf) };
}

function insertInBranch<V>(node: Branch<V>, leaf: Leaf<V>, hash: number, shift: number): Branch<V> {
  const bit = slotBit(hash, shift);
  const index = bitCount(node.bitmap & (bit - 1));
  const child = (node.bitmap & bit) === 0 ? undefined : node.children[index];
  if (child === undefined) {
    return { bitmap: node.bitmap | bit, children: node.children.toSpliced(index, 0, leaf) };
  }
  return { bitmap: node.bitmap, children: node.children.with(index, insert(child, leaf, hash, shift + BITS)) };
}

function collect<V>(node: Node<V>, into: Leaf<V>[]): void {
  if ("bitmap" in node) {
    for (const child of node.children) {
      collect(child, into);
    }
  } else if ("leaves" in node) {
    into.push(...node.leaves);
  } else {
    into.push(node);
  }
}

export class PersistentMap<V> implements ReadonlyMap<string, V> {
  private constructor(
    private readonly root: Branch<V>,
    readonly size: number,
    private readonly nextOrder: number,
  ) {}

  static empty<V>(): PersistentMap<V> {
    return new PersistentMap<V>(emptyBranch, 0, 0);
  }

  get(key: string): V | undefined {
    return find(this.root, hashOf(key), key)?.value;
  }

  has(key: string): boolean {
    return find(this.root, hashOf(key), key) !== undefined;
  }

  /** This map when `key` already holds the identical value; otherwise a new version sharing every untouched node. */
  set(key: string, value: V): PersistentMap<V> {
    const hash = hashOf(key);
    const existing = find(this.root, hash, key);
    if (existing !== undefined && Object.is(existing.value, value)) {
      return this;
    }
    const leaf: Leaf<V> = { key, value, order: existing?.order ?? this.nextOrder };
    const root = insertInBranch(this.root, leaf, hash, 0);
    return existing === undefined ? new PersistentMap(root, this.size + 1, this.nextOrder + 1) : new PersistentMap(root, this.size, this.nextOrder);
  }

  forEach(callback: (value: V, key: string, map: ReadonlyMap<string, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.ordered()) {
      callback.call(thisArg, value, key, this);
    }
  }

  entries(): MapIterator<[string, V]> {
    return this.ordered().entries();
  }

  keys(): MapIterator<string> {
    return this.ordered().keys();
  }

  values(): MapIterator<V> {
    return this.ordered().values();
  }

  [Symbol.iterator](): MapIterator<[string, V]> {
    return this.entries();
  }

  private ordered(): Map<string, V> {
    const leaves: Leaf<V>[] = [];
    collect(this.root, leaves);
    return new Map(leaves.toSorted((left, right) => left.order - right.order).map((leaf) => [leaf.key, leaf.value]));
  }
}
