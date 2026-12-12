import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { buildReport, inventory, outputPath, reportMatches, schemaPath } from './configuration-coverage.mjs';

const root = new URL('../',import.meta.url);
const source = readFileSync(new URL(schemaPath,root),'utf8');
const readReport = () => readFileSync(new URL(outputPath,root),'utf8');

test('checked-in report exactly accounts for the current schema, independent of CRLF checkout', () => {
  const report = buildReport(source);
  const fields = report.rows.filter(row=>row.role==='property');
  assert(reportMatches(source,readReport()));
  assert(reportMatches(source.replaceAll('\n','\r\n'),readReport().replaceAll('\n','\r\n')));
  assert.equal(report.summary.schemaPropertyOccurrences,fields.length);
  assert.equal(report.summary.uniqueSchemaPropertyPaths,new Set(fields.map(row=>row.path)).size);
  assert.equal(report.summary.schemaDetailGaps,report.gaps.length);
  assert(report.gaps.some(row=>row.path==='servers'));
  assert.equal(report.summary.wholeRepositoryClassificationCoverage,null);
  assert.equal(report.summary.ordinaryWebCoverage,null);
  for (const evidence of [...report.rows,...report.runtimeRows].flatMap(row=>row.evidence ?? [])) {
    assert(existsSync(new URL(evidence,root)),'Missing management evidence: '+evidence);
  }
  assert(report.runtimeRows.some(row=>row.path==='monitor.prometheus' && row.persistence==='managed-store-conditional'));
});

test('inventory preserves variants, map entries, source pointers, and omitted runtime details', ()=>{
  const schema = {
    definitions: {node:{type:'object',properties:{child:{$ref:'#/definitions/node'}}}},
    properties:{
      servers:{$comment:'runtime only'},
      config:{type:'array',items:{oneOf:[{
        type:'object',properties:{key:{type:'string',default:'DO_NOT_COPY_THIS_DEFAULT'}},required:['key'],
      },{
        type:'object',properties:{key:{type:'boolean'},headers:{additionalProperties:{type:'string'}}},
      }]}},
      'a/b~c':{patternProperties:{'a.*':{type:'number'}}},
      recursive:{$ref:'#/definitions/node'},
    },
  };
  const {rows,gaps} = inventory(schema);
  const keys = rows.filter(row=>row.path==='config[].key');
  assert.deepEqual(keys.map(row=>[row.types,row.requiredAtParent,row.default]),[
    [['string'],true,'declared-at-schema-pointer'],
    [['boolean'],false,'not-declared-here'],
  ]);
  assert(rows.some(row=>row.path==='config[].headers{key}' && row.role==='dynamic-map-value'));
  assert(rows.some(row=>row.schemaPointer==='/properties/a~1b~0c/patternProperties/a.*'));
  assert(gaps.some(row=>row.reason==='recursive-schema-reference'));
  assert(gaps.some(row=>row.path==='servers'));
  assert(!JSON.stringify(rows).includes('DO_NOT_COPY_THIS_DEFAULT'));
});

test('coverage check refuses a schema addition or missing report', () => {
  const changed = JSON.parse(source);
  changed.properties.extraPreview = {type:'boolean'};
  const raw = JSON.stringify(changed);
  const report = buildReport(raw);
  assert(!reportMatches(raw,readReport()));
  assert(!reportMatches(source,undefined));
  const added = report.rows.find(row=>row.path==='extraPreview');
  assert(added && !added.classification);
});
