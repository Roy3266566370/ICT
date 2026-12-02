/** Offline, transport-independent generated page demonstration contract. */
export interface PageLabParam {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  default: number;
  unit: string;
}

export interface PageLabRecheckPoint {
  input_values: Record<string, number>;
  expected: number | null;
  actual: number | null;
  abs_error: number | null;
  matched: boolean;
}

export interface PageLabMathCheckResult {
  key: string;
  formula: string;
  source: string;
  tolerance: number;
  status: 'passed' | 'failed';
  points_tested: number;
  points_matched: number;
  consistency: number;
  points: PageLabRecheckPoint[];
}

export interface PageLabDeterministicRecheck {
  mode: 'metric_pointwise_recheck' | 'source_expression_check' | 'contract_only';
  status: 'passed' | 'failed' | 'limited' | 'not_applicable';
  note?: string;
  method?: string;
  samples_tested?: number;
  total_points?: number;
  matched_points?: number;
  consistency?: number;
  checks?: PageLabMathCheckResult[];
  extracted_formulas?: string[];
  parseable_formulas?: string[];
  param_coverage?: { covered: number; total: number; percent: number };
}

export interface PageLabSourceTrace {
  material_title: string;
  page_no: number;
  page_title: string;
  source_text_excerpt: string;
  extracted_formulas: string[];
}

export interface PageLabVerification {
  status: 'passed';
  static_security_check: 'passed';
  forbidden_apis_blocked: string[];
  sandbox_dry_run: 'passed';
  view_ast_valid: boolean;
  dynamic_response_verified: boolean;
  tested_samples: number;
  node_count: number;
  param_count: number;
  drag_handle_count: number;
  timeline_stops: number;
  visual_brief_used: boolean;
  cache_hit: boolean;
  duration_ms: number;
  probe_samples?: Array<{ input_values: Record<string, number>; metrics: Record<string, number>; text_values?: string[] }>;
  source_trace?: PageLabSourceTrace;
  deterministic_recheck?: PageLabDeterministicRecheck;
  math_checks_declared?: boolean;
  ai_proposal: {
    model: string;
    vision_model?: string;
    pipeline: string;
    attempts: number;
    title: string;
    param_labels: string[];
    source_page: number;
    source_excerpt: string;
  };
}

export interface PageLabPreset {
  id: string;
  label: string;
  params: Record<string, number>;
}

export interface PageLab {
  verification?: PageLabVerification;
  timeline?: { duration_s: number; stops: Array<{t: number; label: string}> };
  presets?: PageLabPreset[];
  recipe_id?: string;
  data_origin?: 'extracted' | 'sample' | 'model';
  public_params?: string[];
  version: string;
  page_no: number;
  title: string;
  summary: string;
  explain: string[];
  params: PageLabParam[];
  program: string;
  content_hash: string;
  generator: { model: string; attempts: number; pipeline?: string; recipe_id?: string };
  created_at: string;
}
