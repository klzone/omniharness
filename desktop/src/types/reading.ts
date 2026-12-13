// Reading room & RSS types (OD-READ-001/002).

export interface ReadingChapter {
  title: string;
  paragraphs: string[];
}

export interface ReadingProgress {
  percent: number;
  updated_at: string;
  /** UTC 日期（YYYY-MM-DD）-> 真实阅读秒数；旧版文件可能缺省。 */
  daily_seconds?: Record<string, number>;
}

export interface ReadingAnnotation {
  id: string;
  kind: "highlight" | "bookmark" | "thought";
  chapter_index: number;
  paragraph_index: number;
  start: number;
  end: number;
  quote: string;
  body: string;
  color: string;
  source: "user" | "ai";
  created_at: string;
  updated_at: string;
}

export interface ReadingAnnotationDraft {
  kind: "highlight" | "bookmark" | "thought";
  chapter_index: number;
  paragraph_index: number;
  start?: number | null;
  end?: number | null;
  quote?: string;
  body?: string;
  color?: string;
  source?: "user" | "ai";
}

export interface ReadingAnnotationPatch {
  body?: string;
  color?: string;
}

export interface ReadingSavedNote {
  note_id: string;
  title: string;
  created_at: string;
  relative_path: string;
  bytes: number;
  annotation_ids: string[];
  verified_citations: number;
  unverified_citations: string[];
}

export interface ReadingBookMeta {
  schema: string;
  book_id: string;
  title: string;
  author: string;
  source_name: string;
  source_format: string;
  imported_at: string;
  updated_at: string;
  chapter_count: number;
  paragraph_count: number;
  char_count: number;
  annotation_count: number;
  note_count: number;
  /** thought 批注数（闪记）；旧版 meta 可能缺省。 */
  thought_count?: number | null;
  /** meta/ 下的封面文件名；无封面为 null。 */
  cover?: string | null;
  progress_percent: number;
  /** 0 = 媒体提取上线前的旧正文；1 = 已带媒体标记。 */
  media_version?: number;
}

export interface ReadingBook {
  schema: string;
  book_id: string;
  title: string;
  author: string;
  source_name: string;
  source_format: string;
  source_path: string;
  source_sha256: string;
  cover?: string;
  imported_at: string;
  updated_at: string;
  chapters: ReadingChapter[];
  annotations: ReadingAnnotation[];
  notes: ReadingSavedNote[];
  progress: ReadingProgress;
  media_version?: number;
}

export interface ReadingLibrary {
  root: string;
  books: ReadingBookMeta[];
}

export interface ReadingImportResult {
  book: ReadingBookMeta;
  existing: boolean;
}

export interface ReadingNoteFile {
  file_name: string;
  relative_path: string;
  content: string;
  bytes: number;
}

export interface ReadingStats {
  books: number;
  finished: number;
  chars: number;
  annotations: number;
  notes: number;
  thoughts: number;
  rss_articles: number;
  month_minutes: number;
  streak_days: number;
}

export interface ReadingRefreshResult {
  book: ReadingBook;
  unresolved: number;
}

export interface ReadingMediaPayload {
  mime: string;
  bytes: number;
  data_base64: string;
}

export interface RssSubscription {
  id: string;
  url: string;
  name: string;
  group: string;
  added_at: string;
  last_fetched_at: string;
  last_error: string;
}

export interface RssPresetSource {
  name: string;
  url: string;
  group: string;
}

export interface RssArticleMeta {
  schema: string;
  book_id: string;
  subscription_id: string;
  feed_url: string;
  guid: string;
  link: string;
  title: string;
  author: string;
  published_at: string;
  published_ts: number;
  fetched_at: string;
  read: boolean;
  /** 收藏的文章不受 30 天显示过滤影响。 */
  favorite: boolean;
  /** 条目附带的非图片媒体（播客音频、视频、文件）；旧数据缺省为空。 */
  attachments?: RssAttachment[];
}

export interface RssAttachment {
  url: string;
  mime: string;
  title: string;
  size_bytes: number;
}

export interface RssArticleRefreshResult {
  updated: boolean;
  reason: string;
}

export interface RssFetchFailure {
  subscription_id: string;
  name: string;
  message: string;
}

export interface RssFetchReport {
  fetched: number;
  failed: number;
  added: number;
  skipped: number;
  errors: RssFetchFailure[];
}
