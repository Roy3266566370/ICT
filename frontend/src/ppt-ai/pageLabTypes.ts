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

export interface PageLab {
  verification?: PageLabVerification;
  timeline?: { duration_s: number; stops: Array<{t: number; label: string}> };
  public_params?: string[];
  version: string;
  page_no: number;
  title: string;
  summary: string;
  explain: string[];
  params: PageLabParam[];
  program: string;
  content_hash: string;
  generator: { model: string; attempts: number };
  created_at: string;
}
