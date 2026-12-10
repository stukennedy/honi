/** Marks a namespaced vector, so a search without a namespace can leave it out. */
export const NAMESPACE_METADATA = 'honi_namespace';
const UNSCOPED_OVERFETCH = 4;
/** Vectorize's topK ceiling when metadata is returned. */
const MAX_TOP_K_WITH_METADATA = 50;

export interface SemanticResult {
  text: string;
  score: number;
  metadata: Record<string, string>;
}

export interface SemanticMemoryOptions {
  /** Workers AI embedding model. Its dimensions must match the index. Defaults to `@cf/baai/bge-base-en-v1.5`. */
  model?: string;
  /** Matches scoring at or below this are dropped. Defaults to 0.7. */
  minScore?: number;
}

export const DEFAULT_EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';
export const DEFAULT_MIN_SCORE = 0.7;

export class SemanticMemory {
  private readonly model: string;
  private readonly minScore: number;

  constructor(
    private vectorize: VectorizeIndex,
    private ai: Ai,
    options: SemanticMemoryOptions = {},
  ) {
    this.model = options.model ?? DEFAULT_EMBEDDING_MODEL;
    this.minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  }

  async embed(text: string): Promise<number[]> {
    const [values] = await this.embedMany([text]);
    return values;
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    const result = await (this.ai.run as (model: string, inputs: unknown) => Promise<unknown>)(
      this.model,
      { text: texts },
    );
    return (result as { data: number[][] }).data;
  }

  async upsert(
    id: string,
    text: string,
    metadata: Record<string, string>,
    namespace?: string,
  ): Promise<void> {
    const values = await this.embed(text);
    await this.vectorize.upsert([
      {
        id,
        values,
        metadata: { ...metadata, text, ...(namespace ? { [NAMESPACE_METADATA]: namespace } : {}) },
        ...(namespace ? { namespace } : {}),
      },
    ]);
  }

  async search(
    query: string,
    topK = 3,
    filter?: VectorizeVectorMetadataFilter,
    /**
     * Vectorize namespace to search. Applied before the similarity search, so
     * nothing outside it is scored. Without one, the query covers every
     * namespace, so vectors written into a namespace are dropped from the
     * results: only unnamespaced vectors come back.
     */
    namespace?: string,
  ): Promise<SemanticResult[]> {
    const values = await this.embed(query);
    const matches = await this.vectorize.query(values, {
      topK: namespace ? topK : Math.max(topK, Math.min(topK * UNSCOPED_OVERFETCH, MAX_TOP_K_WITH_METADATA)),
      returnMetadata: 'all',
      ...(filter ? { filter } : {}),
      ...(namespace ? { namespace } : {}),
    });
    return matches.matches
      .filter((m) => m.score > this.minScore)
      .filter((m) => namespace !== undefined || m.metadata?.[NAMESPACE_METADATA] === undefined)
      .slice(0, topK)
      .map((m) => ({
        text: (m.metadata?.text as string) ?? '',
        score: m.score,
        metadata: (m.metadata ?? {}) as Record<string, string>,
      }));
  }
}
