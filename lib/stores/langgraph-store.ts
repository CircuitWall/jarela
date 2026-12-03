import { BaseStore } from "@langchain/langgraph-checkpoint";
import type { Operation, OperationResults, Item } from "@langchain/langgraph-checkpoint";
import { getMemory, putMemory, deleteMemory, listMemory } from "@/lib/stores/memory";
import { parseJsonSafe } from "@/lib/utils/json";
import type { MemoryRow } from "@/lib/stores/memory";

function toItem(namespace: string[], row: MemoryRow): Item {
  return {
    namespace,
    key: row.key,
    value: parseJsonSafe<Record<string, unknown>>(row.value, { _raw: row.value }),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export class SqliteMemoryStore extends BaseStore {
  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const results = await Promise.all(
      operations.map(async (op): Promise<Item | null | Item[] | void> => {
        // GetOperation: { namespace, key } — no "value" or "namespacePrefix"
        if ("key" in op && "namespace" in op && !("value" in op) && !("namespacePrefix" in op)) {
          const ns = op.namespace.join("/");
          const row = getMemory(ns, op.key);
          return row ? { ...toItem(op.namespace, row), key: op.key } : null;
        }

        // PutOperation: { namespace, key, value }
        if ("value" in op && "namespace" in op && "key" in op) {
          const ns = op.namespace.join("/");
          if (op.value === null) {
            deleteMemory(ns, op.key);
          } else {
            putMemory(ns, op.key, op.value);
          }
          return undefined;
        }

        // SearchOperation: { namespacePrefix, ... }
        if ("namespacePrefix" in op) {
          const prefix = (op.namespacePrefix as string[]).join("/");
          const limit = "limit" in op && typeof op.limit === "number" ? op.limit : 10;
          return listMemory(prefix || undefined, undefined, limit).map((r) => toItem(r.namespace.split("/"), r));
        }

        return undefined;
      }),
    );
    return results as unknown as OperationResults<Op>;
  }
}
