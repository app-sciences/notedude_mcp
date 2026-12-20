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

type Filter = [string, "==" | "array-contains", unknown];

class FakeQuery {
  constructor(
    private readonly db: FakeFirestore,
    private readonly path: string,
    private readonly filters: Filter[] = [],
    private readonly max: number | null = null,
    private readonly fields: string[] | null = null,
  ) {}
  where(field: string, op: string, value: unknown) {
    if (op !== "==" && op !== "array-contains") {
      throw new Error("only == and array-contains are supported");
    }
    return new FakeQuery(
      this.db,
      this.path,
      [...this.filters, [field, op, value]],
      this.max,
      this.fields,
    );
  }
  limit(max: number) {
    return new FakeQuery(this.db, this.path, this.filters, max, this.fields);
  }
  select(...fields: string[]) {
    return new FakeQuery(this.db, this.path, this.filters, this.max, fields);
  }
  async get() {
    this.db.queries.push({
      path: this.path,
      filters: this.filters,
      limit: this.max,
      select: this.fields,
    });
    const docs = [...this.db.docs.entries()]
      .filter(([path]) => {
        const rest = path.slice(this.path.length + 1);
        return path.startsWith(`${this.path}/`) && !rest.includes("/");
      })
      .filter(([, data]) =>
        this.filters.every(([field, op, value]) =>
          op === "=="
            ? data[field] === value
            : Array.isArray(data[field]) &&
              (data[field] as unknown[]).includes(value),
        ),
      )
      .slice(0, this.max ?? undefined)
      .map(([path, data]) => {
        const shown = this.fields
          ? Object.fromEntries(
              this.fields.filter((f) => f in data).map((f) => [f, data[f]]),
            )
          : data;
        return {
          id: path.split("/").at(-1) as string,
          ref: new FakeDocRef(this.db, path),
          data: () => ({ ...shown }),
        };
      });
    return { docs, size: docs.length, empty: docs.length === 0 };
  }
  doc(id: string) {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }
}

/** A small in-memory Firestore for adapter tests. Supports the calls the adapters use. */
export class FakeFirestore {
  readonly docs = new Map<string, Data>();
  readonly queries: {
    path: string;
    filters: Filter[];
    limit: number | null;
    select: string[] | null;
  }[] = [];
  batchCommits = 0;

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

  async getAll(...refs: FakeDocRef[]) {
    return Promise.all(refs.map((ref) => ref.get()));
  }

  async runTransaction<T>(
    run: (transaction: {
      get(ref: FakeDocRef): Promise<FakeSnapshot>;
      getAll(...refs: FakeDocRef[]): Promise<FakeSnapshot[]>;
      set(ref: FakeDocRef, data: Data, options?: { merge?: boolean }): void;
      update(ref: FakeDocRef, data: Data): void;
      delete(ref: FakeDocRef): void;
    }) => Promise<T>,
  ): Promise<T> {
    return run({
      get: (ref) => ref.get(),
      getAll: (...refs) => this.getAll(...refs),
      set: (ref, data, options) =>
        this.write(ref.path, data, options?.merge === true),
      update: (ref, data) => this.write(ref.path, data, true),
      delete: (ref) => {
        this.docs.delete(ref.path);
      },
    });
  }

  failNextCommit = false;

  batch() {
    const operations: Array<() => void> = [];
    return {
      set: (ref: FakeDocRef, data: Data, options?: { merge?: boolean }) => {
        operations.push(() =>
          this.write(ref.path, data, options?.merge === true),
        );
      },
      create: (ref: FakeDocRef, data: Data) => {
        operations.push(() => {
          if (this.docs.has(ref.path)) throw new Error("ALREADY_EXISTS");
          this.write(ref.path, data, false);
        });
      },
      delete: (ref: FakeDocRef) => {
        operations.push(() => this.docs.delete(ref.path));
      },
      commit: async () => {
        if (this.failNextCommit) {
          this.failNextCommit = false;
          throw new Error("commit failed");
        }
        this.batchCommits += 1;
        for (const operation of operations) operation();
      },
    };
  }

  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}
