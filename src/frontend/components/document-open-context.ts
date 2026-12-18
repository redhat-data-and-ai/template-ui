import { createContext } from "react";

export type DocumentActions = {
  openDocument: (fileId: string, href?: string) => void;
  selectTurn: (turnId: string) => void;
  hasReference: (fileId: string) => boolean;
};

export const DocumentOpenContext = createContext<DocumentActions | null>(null);
