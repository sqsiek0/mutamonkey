export const REPORT_FORMATS = ["terminal", "json", "html"] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export const ANNOTATE_FORMATS = ["terminal", "json", "github"] as const;
export type AnnotateFormat = (typeof ANNOTATE_FORMATS)[number];

export const EXCLUSION_TARGETS = ["file", "folder", "operator", "group", "id"] as const;
export type ExclusionTarget = (typeof EXCLUSION_TARGETS)[number];

export type TypeCheckLevel = 0 | 1 | 2 | 3;
export type Optimization = 0 | 1 | 2 | 3 | "p" | "z";

export type Exclusion = {
  readonly target: ExclusionTarget;
  readonly value: string;
  readonly reason: string;
};

export type Equivalence = {
  readonly mutantId: string;
  readonly reason: string;
  readonly inputIdentity: string;
  readonly configIdentity: string;
};

export type CompileSettings = {
  readonly typeCheckLevel: TypeCheckLevel | null;
  readonly optimization: Optimization | null;
};

export type TestPaths = {
  readonly sources: readonly string[];
  readonly helpers: readonly string[];
};

export type Timeouts = {
  readonly buildSeconds: number | null;
  readonly startSeconds: number | null;
  readonly testSeconds: number | null;
};

// Settings shared by `plan` and `run`. null means "not given", not a default value.
export type StudySettings = {
  readonly project: string;
  readonly configPath: string | null;
  readonly device: string;
  readonly sdk: string;
  readonly scope: readonly string[] | null;
  readonly hasToFalse: boolean;
  readonly removeNullGuards: boolean;
  readonly limit: number | null;
  readonly out: string;
  readonly compile: CompileSettings;
  readonly tests: TestPaths;
  readonly exclude: readonly Exclusion[];
  readonly equivalent: readonly Equivalence[];
};

export type PlanInvocation = {
  readonly command: "plan";
  readonly study: StudySettings;
  readonly json: boolean;
};

export type PreviewInvocation = {
  readonly command: "preview";
  readonly study: StudySettings;
  readonly key: string | null;
  readonly buildSeconds: number | null;
  readonly json: boolean;
};

export type RunInvocation = {
  readonly command: "run";
  readonly study: StudySettings;
  readonly key: string | null;
  readonly thresholdPercent: number | null;
  readonly reportFormats: readonly ReportFormat[];
  readonly timeouts: Timeouts;
  readonly keepWorkspaces: boolean;
  readonly noColor: boolean;
  readonly quiet: boolean;
};

export type ReportInvocation = {
  readonly command: "report";
  readonly runDir: string;
  readonly formats: readonly ReportFormat[];
};

export type DiffSource =
  | { readonly kind: "stdin" }
  | { readonly kind: "file"; readonly path: string };

export type AnnotateInvocation = {
  readonly command: "annotate";
  readonly reportPath: string;
  readonly diff: DiffSource;
  readonly format: AnnotateFormat;
  readonly projectPrefix: string | null;
};

// Result of validating argv and config. Once it exists, invalid input no longer does.
export type Invocation = PlanInvocation | PreviewInvocation | RunInvocation | ReportInvocation | AnnotateInvocation;
