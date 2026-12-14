/**
 * SQL tooling shared by the editor and its tests: engine-aware statement splitting,
 * bind-variable detection, completion context and copy/export formats. Pure TypeScript.
 */
export { Lexer, tokenize, type Token, type TokenType } from './lexer'
export { splitStatements, statementAt, type SplitOptions, type Statement } from './split'
export { findBinds, type BindVariable } from './binds'
export { identifierChainAt, sameIdent, tableRefs, type IdentifierChain, type TableRef } from './completion'
export { quoteIdent, sqlLiteral, toCsv, toInsert, toJson, toTsv } from './export'
export { alterScript, createScript, type DesignColumn, type DesignScript, type TableDraft } from './design'
export { dmlScript, parseCellInput, valueLiteral, type DmlStatement, type RowEdit } from './dml'
