import type { Firestore } from "firebase-admin/firestore";

type Data = Record<string, unknown>;

class FakeSnapshot {
  constructor(
    readonly id: string,
    private readonly value: Data | undefined,
  ) {}
  get exists(): boolean {
    return this.value !== undefined;
  }
  data(): Data | undefined {
    return this.value === undefined ? undefined : { ...this.value };
  }
}

class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    readonly path: string,
  ) {}
  get id(): string {
    return this.path.split("/").at(-1) as string;
  }
  async get() {
    return new FakeSnapshot(this.id, this.db.docs.get(this.path));
  }
  async set(data: Data, options?: { merge?: boolean }) {
    this.db.write(this.path, data, options?.merge === true);
  }
  async update(data: Data) {
    if (!this.db.docs.has(this.path)) throw new Error("NOT_FOUND");
    this.db.write(this.path, data, true);
  }
  async delete() {
    this.db.docs.delete(this.path);
  }
}

class FakeQuery {
  constructor(
    private readonly db: FakeFirestore,
    private readonly path: string,
    private readonly filters: Array<[string, unknown]> = [],
  ) {}
  where(field: string, op: string, value: unknown) {
    if (op !== "==") throw new Error("only == is supported");
    return new FakeQuery(this.db, this.path, [...this.filters, [field, value]]);
  }
  async get() {
    const docs = [...this.db.docs.entries()]
      .filter(([path]) => {
        const rest = path.slice(this.path.length + 1);
        return path.startsWith(`${this.path}/`) && !rest.includes("/");
      })
      .filter(([, data]) =>
        this.filters.every(([field, value]) => data[field] === value),
      )
      .map(([path, data]) => ({
        id: path.split("/").at(-1) as string,
        ref: new FakeDocRef(this.db, path),
        data: () => ({ ...data }),
      }));
    return { docs, size: docs.length };
  }
  doc(id: string) {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }
}

/** A small in-memory Firestore for adapter tests. Supports the calls the adapters use. */
export class FakeFirestore {
  readonly docs = new Map<string, Data>();

  write(path: string, data: Data, merge: boolean) {
    const next = merge
      ? { ...(this.docs.get(path) ?? {}), ...data }
      : { ...data };
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete next[key];
    }
    this.docs.set(path, next);
  }

  collection(path: string) {
    return new FakeQuery(this, path);
  }

  async runTransaction<T>(
    run: (transaction: {
      get(ref: FakeDocRef): Promise<FakeSnapshot>;
      set(ref: FakeDocRef, data: Data): void;
      update(ref: FakeDocRef, data: Data): void;
      delete(ref: FakeDocRef): void;
    }) => Promise<T>,
  ): Promise<T> {
    return run({
      get: (ref) => ref.get(),
      set: (ref, data) => this.write(ref.path, data, false),
      update: (ref, data) => this.write(ref.path, data, true),
      delete: (ref) => {
        this.docs.delete(ref.path);
      },
    });
  }

  batch() {
    const operations: Array<() => void> = [];
    return {
      set: (ref: FakeDocRef, data: Data) => {
        operations.push(() => this.write(ref.path, data, false));
      },
      update: (ref: FakeDocRef, data: Data) => {
        operations.push(() => {
          if (!this.docs.has(ref.path)) throw new Error("NOT_FOUND");
          this.write(ref.path, data, true);
        });
      },
      delete: (ref: FakeDocRef) => {
        operations.push(() => this.docs.delete(ref.path));
      },
      commit: async () => {
        for (const operation of operations) operation();
      },
    };
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}
