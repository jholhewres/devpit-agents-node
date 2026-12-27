import { AllowList, type Credentials, loadCredentials } from "@devpit/node-core";
import type { CommandContext } from "./context.ts";
import { sayExposed } from "./exposed.ts";

/** The node's credentials and allow-list as status and doctor show them, with why a file was refused. */
export type LocalState = {
  credentials?: Credentials;
  credentialsError?: string;
  folders: number;
  /** The person's common folders are open with no list. */
  automatic: boolean;
  /** Any folder of the computer. */
  free?: boolean;
  foldersError?: string;
};

export async function readLocalState(ctx: CommandContext): Promise<LocalState> {
  const state: LocalState = { folders: 0, automatic: false };
  try {
    state.credentials = await loadCredentials(ctx.paths, sayExposed(ctx.err));
  } catch (error) {
    // The messages name the file and the refusal, never its contents.
    state.credentialsError = (error as Error).message;
  }
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
  try {
    await list.load();
    state.folders = list.list().length;
    state.automatic = list.automatic && state.folders > 0;
    state.free = state.automatic && list.free;
  } catch (error) {
    state.foldersError = (error as Error).message;
  }
  return state;
}
