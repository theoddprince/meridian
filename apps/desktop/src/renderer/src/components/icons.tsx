import {
  Braces,
  Columns3,
  Database,
  Eye,
  Folder,
  Hash,
  KeyRound,
  Layers,
  ListTree,
  Package,
  Server,
  SquareFunction,
  Table2,
  Zap,
  type LucideIcon
} from 'lucide-react'
import type { EngineId, ObjectKind } from '@meridian/core'

export const KIND_ICONS: Record<ObjectKind, LucideIcon> = {
  table: Table2,
  view: Eye,
  materialized_view: Layers,
  index: ListTree,
  sequence: Hash,
  procedure: Braces,
  function: SquareFunction,
  package: Package,
  trigger: Zap
}

export const ENGINE_COLORS: Record<EngineId, string> = {
  oracle: '#c74634',
  postgres: '#336791',
  mssql: '#a91d22',
  mysql: '#00758f',
  sqlite: '#0f80cc'
}

export const ENGINE_SHORT: Record<EngineId, string> = {
  oracle: 'ORA',
  postgres: 'PG',
  mssql: 'MS',
  mysql: 'MY',
  sqlite: 'SQ'
}

export function EngineBadge({ engine }: { engine: EngineId }): React.JSX.Element {
  return (
    <span className="engine-badge" style={{ background: ENGINE_COLORS[engine] }}>
      {ENGINE_SHORT[engine]}
    </span>
  )
}

export {
  Columns3 as ColumnIcon,
  Database as SchemaIcon,
  Folder as FolderIcon,
  KeyRound as KeyIcon,
  Server as ServerIcon
}
