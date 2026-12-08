export interface BrowserWindowInfo {
  id: number;
  kind: 'main' | 'page';
  page?: number;
  focused: boolean;
}

export interface WindowPort {
  list(): BrowserWindowInfo[];
  attach(tabId: number, page: number): BrowserWindowInfo;
}
