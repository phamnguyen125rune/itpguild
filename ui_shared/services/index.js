import { createAppSessionService } from "./appSessionService.js";
import { createChatService } from "./chatService.js";
import { createFileService } from "./fileService.js";
import { createPeerService } from "./peerService.js";
import { createPersonalJournalService } from "./personalJournalService.js";
import { createPluginService } from "./pluginService.js";
import { createShelfService } from "./shelfService.js";
import { fmtBytes } from "./store.js";

/**
 * Khởi tạo toàn bộ Tầng Services dùng chung cho FE 1 (ui/), FE 2 (ui_alt/) hoặc test Node.
 */
export function createAppServices({ itp }) {
  const session = createAppSessionService({ itp });
  const chat = createChatService({ itp, session });
  const peers = createPeerService({ itp, session });
  const files = createFileService({ itp, session });
  const shelves = createShelfService({ itp });
  const { personal, journal } = createPersonalJournalService({ itp });
  const plugins = createPluginService({ itp, session });

  return {
    itp,
    fmtBytes,
    session,
    chat,
    peers,
    files,
    shelves,
    personal,
    journal,
    plugins,
  };
}

if (typeof window !== "undefined" && window.ITP) {
  window.ITPServices = createAppServices({ itp: window.ITP });
}
