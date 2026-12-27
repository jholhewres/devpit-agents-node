/** What the app uses of Electrobun, whose own types come only with its build tools. */
declare module "electrobun/main" {
  export type MenuItem =
    | { type: "divider" }
    | {
        type: "normal" | "checkbox";
        label: string;
        action?: string;
        enabled?: boolean;
        checked?: boolean;
      };
  export class Tray {
    visible: boolean;
    constructor(options: { title?: string; image?: string; template?: boolean });
    setMenu(menu: MenuItem[]): void;
    setImage(path: string): void;
    on(name: "tray-clicked", handler: (event: { data: { action: string } }) => void): void;
    remove(): void;
  }
  export class BrowserWindow {
    constructor(options: {
      title: string;
      html: string;
      frame: { width: number; height: number };
      /** The page gets no way to call the app. */
      sandbox: boolean;
      navigationRules: string;
    });
    webview: {
      loadURL(url: string): void;
      setNavigationRules(rules: string[]): void;
      on(name: "new-window-open", handler: (event: { data: { detail: unknown } }) => void): void;
    };
    on(name: "close", handler: () => void): void;
    activate(): void;
    minimize(): void;
    close(): void;
  }
  export const Utils: {
    openExternal(url: string): boolean;
    quit(code?: number): boolean;
    showNotification(options: { title: string; body?: string }): string;
    showMessageBox(options: {
      type?: "info" | "warning" | "error" | "question";
      title?: string;
      message?: string;
      detail?: string;
      buttons?: string[];
      defaultId?: number;
      cancelId?: number;
    }): Promise<{ response: number }>;
  };
}
