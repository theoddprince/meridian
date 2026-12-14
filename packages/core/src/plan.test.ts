import { describe, expect, it } from 'vitest'
import {
  mssqlPlan,
  mysqlJsonPlan,
  mysqlTreePlan,
  oraclePlan,
  parseXml,
  postgresPlan,
  sqlitePlan,
  type PlanNode
} from './plan'

/** The tree as "operation [object]" lines, indented by depth. */
const outline = (nodes: PlanNode[], depth = 0): string[] =>
  nodes.flatMap((n) => [
    `${'  '.repeat(depth)}${n.operation}${n.object ? ` [${n.object}]` : ''}`,
    ...outline(n.children, depth + 1)
  ])

describe('postgresPlan', () => {
  it('names data-changing steps by their operation', () => {
    const [update] = postgresPlan([
      { Plan: { 'Node Type': 'ModifyTable', Operation: 'Update', 'Relation Name': 'big', Plans: [] } }
    ])
    expect(update?.operation).toBe('Update')
    expect(update?.object).toBe('big')
  })

  it('reads nodes, objects, conditions and per-loop actuals', () => {
    const plans = postgresPlan([
      {
        Plan: {
          'Node Type': 'Nested Loop',
          'Join Type': 'Left',
          'Total Cost': 20.5,
          'Plan Rows': 10,
          'Actual Rows': 3,
          'Actual Loops': 1,
          'Actual Total Time': 0.25,
          Plans: [
            { 'Node Type': 'Seq Scan', 'Relation Name': 'customers', Schema: 'public', Alias: 'c', Filter: '(id > 1)' },
            {
              'Node Type': 'Index Scan',
              'Relation Name': 'orders',
              Schema: 'public',
              Alias: 'orders',
              'Index Name': 'ix_orders_customer',
              'Index Cond': '(customer_id = c.id)',
              'Actual Rows': 2,
              'Actual Loops': 3,
              'Actual Total Time': 0.01
            }
          ]
        }
      }
    ])
    expect(outline(plans)).toEqual([
      'Nested Loop (Left)',
      '  Seq Scan [public.customers c]',
      '  Index Scan [public.orders using ix_orders_customer]'
    ])
    const scan = plans[0]?.children[1]
    expect(scan?.details).toEqual(['Index Cond: (customer_id = c.id)'])
    expect(scan?.actualRows).toBe(6)
    expect(scan?.actualMs).toBeCloseTo(0.03)
    expect(plans[0]?.cost).toBe(20.5)
  })
})

describe('mysqlTreePlan', () => {
  it('reads EXPLAIN ANALYZE output with costs and actuals', () => {
    const text = [
      '-> Nested loop inner join  (cost=1.15 rows=2) (actual time=0.0601..0.0727 rows=3 loops=1)',
      '    -> Filter: (c.id is not null)  (cost=0.45 rows=2) (actual time=0.03..0.04 rows=2 loops=1)',
      '        -> Table scan on c  (cost=0.45 rows=2) (actual time=0.02..0.03 rows=2 loops=1)',
      '    -> Index lookup on o using ix_orders_customer (customer_id=c.id)  (cost=0.3 rows=1) (actual time=0.005..0.006 rows=1.5 loops=2)'
    ].join('\n')
    const plans = mysqlTreePlan(text)
    expect(outline(plans)).toEqual([
      'Nested loop inner join',
      '  Filter: (c.id is not null)',
      '    Table scan on c [c]',
      '  Index lookup on o using ix_orders_customer (customer_id=c.id) [o using ix_orders_customer]'
    ])
    const lookup = plans[0]?.children[1]
    expect(lookup).toMatchObject({ cost: 0.3, rows: 1, actualRows: 3, loops: 2 })
    expect(lookup?.actualMs).toBeCloseTo(0.012)
  })

  it('reads the estimated tree format', () => {
    expect(mysqlTreePlan('-> Table scan on t  (cost=0.35 rows=1)\n')).toMatchObject([
      { operation: 'Table scan on t', cost: 0.35, rows: 1, actualRows: undefined }
    ])
  })
})

describe('mysqlJsonPlan', () => {
  it('turns the JSON format into a tree', () => {
    const plans = mysqlJsonPlan({
      query_block: {
        select_id: 1,
        cost_info: { query_cost: '1.15' },
        nested_loop: [
          { table: { table_name: 'c', access_type: 'ALL', rows_examined_per_scan: 2, attached_condition: 'c.id > 1' } },
          { table: { table_name: 'o', access_type: 'ref', key: 'ix', rows_examined_per_scan: 1 } }
        ]
      }
    })
    expect(outline(plans)).toEqual(['query block', '  ALL on c [c]', '  ref on o [o]'])
    expect(plans[0]?.cost).toBe(1.15)
    expect(plans[0]?.children[0]?.details).toEqual(['access_type: ALL', 'attached_condition: c.id > 1'])
  })
})

describe('mssqlPlan', () => {
  const xml = `<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.6">
  <BatchSequence><Batch><Statements>
    <StmtSimple StatementText="SELECT * FROM t WHERE a &gt; 1" StatementType="SELECT" StatementSubTreeCost="0.0065" StatementEstRows="3">
      <QueryPlan>
        <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="3" EstimatedTotalSubtreeCost="0.0065">
          <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="3" ActualExecutions="1" ActualElapsedms="2"/></RunTimeInformation>
          <NestedLoops Optimized="0">
            <RelOp NodeId="1" PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan" EstimateRows="3" EstimatedTotalSubtreeCost="0.003">
              <IndexScan Ordered="0">
                <Object Database="[db]" Schema="[dbo]" Table="[t]" Index="[PK_t]"/>
                <Predicate><ScalarOperator ScalarString="[db].[dbo].[t].[a]&gt;(1)"/></Predicate>
              </IndexScan>
            </RelOp>
            <RelOp NodeId="2" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="1" EstimatedTotalSubtreeCost="0.003">
              <IndexScan><Object Schema="[dbo]" Table="[u]" Index="[ix_u]"/>
                <SeekPredicates><SeekPredicateNew><SeekKeys><Prefix><RangeExpressions>
                  <ScalarOperator ScalarString="[t].[id]"/></RangeExpressions></Prefix></SeekKeys></SeekPredicateNew></SeekPredicates>
              </IndexScan>
            </RelOp>
          </NestedLoops>
        </RelOp>
      </QueryPlan>
    </StmtSimple>
  </Statements></Batch></BatchSequence>
</ShowPlanXML>`

  it('reads statements, operators, objects, predicates and run-time counters', () => {
    const plans = mssqlPlan(xml)
    expect(outline(plans)).toEqual([
      'SELECT',
      '  Nested Loops (Inner Join)',
      '    Clustered Index Scan [dbo.t (PK_t)]',
      '    Index Seek [dbo.u (ix_u)]'
    ])
    expect(plans[0]?.details).toEqual(['SELECT * FROM t WHERE a > 1'])
    const join = plans[0]?.children[0]
    expect(join).toMatchObject({ actualRows: 3, loops: 1, actualMs: 2, cost: 0.0065 })
    expect(join?.children[0]?.details).toEqual(['Predicate: [db].[dbo].[t].[a]>(1)'])
    expect(join?.children[1]?.details).toEqual(['Seek: [t].[id]'])
  })

  it('parses attributes and entities', () => {
    const doc = parseXml(`<a x="1 &amp; 2" y='&#65;'><b/><c></c></a>`)
    expect(doc.children[0]).toEqual({
      name: 'a',
      attrs: { x: '1 & 2', y: 'A' },
      children: [
        { name: 'b', attrs: {}, children: [] },
        { name: 'c', attrs: {}, children: [] }
      ]
    })
  })
})

describe('oraclePlan', () => {
  it('builds the tree from PLAN_TABLE rows', () => {
    const plans = oraclePlan([
      { id: 0, parentId: null, operation: 'SELECT STATEMENT', cost: 4, cardinality: 2 },
      { id: 1, parentId: 0, operation: 'HASH JOIN', cost: 4, accessPredicates: '"O"."CUSTOMER_ID"="C"."ID"' },
      { id: 2, parentId: 1, operation: 'TABLE ACCESS', options: 'FULL', objectOwner: 'HR', objectName: 'CUSTOMERS' },
      { id: 3, parentId: 1, operation: 'INDEX', options: 'RANGE SCAN', objectOwner: 'HR', objectName: 'IX_O' }
    ])
    expect(outline(plans)).toEqual([
      'SELECT STATEMENT',
      '  HASH JOIN',
      '    TABLE ACCESS FULL [HR.CUSTOMERS]',
      '    INDEX RANGE SCAN [HR.IX_O]'
    ])
    expect(plans[0]?.children[0]?.details).toEqual(['Access: "O"."CUSTOMER_ID"="C"."ID"'])
  })
})

describe('sqlitePlan', () => {
  it('builds the tree from EXPLAIN QUERY PLAN rows', () => {
    const plans = sqlitePlan([
      { id: 3, parent: 0, detail: 'SCAN c' },
      { id: 5, parent: 0, detail: 'SEARCH o USING INDEX ix_orders_customer (customer_id=?)' },
      { id: 9, parent: 0, detail: 'CORRELATED SCALAR SUBQUERY 1' },
      { id: 12, parent: 9, detail: 'SEARCH x USING COVERING INDEX ix_x (a=?)' }
    ])
    expect(outline(plans)).toEqual([
      'SCAN c [c]',
      'SEARCH o USING INDEX ix_orders_customer (customer_id=?) [o using ix_orders_customer]',
      'CORRELATED SCALAR SUBQUERY 1',
      '  SEARCH x USING COVERING INDEX ix_x (a=?) [x using ix_x]'
    ])
  })
})
