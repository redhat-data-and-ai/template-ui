import { createContext } from "react";

export type DocumentActions = {
  selectTurn: (turnId: string) => void;
};

export const DocumentOpenContext = createContext<DocumentActions | null>(null);
