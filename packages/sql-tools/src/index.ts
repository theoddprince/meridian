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
export {
  compareData,
  compareSchemas,
  dataSyncScript,
  diffLines,
  retarget,
  scriptText,
  syncScript,
  type DataDiff,
  type DiffLine,
  type DiffStatus,
  type ObjectDiff,
  type SchemaSnapshot,
  type SnapshotObject,
  type SyncOptions,
  type SyncScript
} from './compare'
export {
  aliasFor,
  buildQuery,
  filterValue,
  OPS_WITHOUT_VALUE,
  type Aggregate,
  type FilterOp,
  type JoinType,
  type QbColumn,
  type QbFilter,
  type QbJoin,
  type QbSort,
  type QbTable,
  type QueryModel
} from './query-builder'
export { columnNameFor, detectDelimiter, inferColumns, parseCsv, placeholder } from './import'
