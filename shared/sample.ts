// The answer of GET /api/sample: whether there is sample data, and which projects are the made-up ones.
export interface SampleAnswer {
  present: boolean;
  projects: number;
  /** The sample projects that are there now, with their present names. Left out when there is no sample data. */
  list?: { id: string; name: string }[];
}
