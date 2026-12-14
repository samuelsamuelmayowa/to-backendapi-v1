'use strict';
const { classifyDatabase, aggregateDatabase } = require('./database-insights.cjs');
const { relatedRequest } = require('./observability.cjs');

const spanKey = row => [row.project_id,row.trace_id,row.span_id].join(':');
const parentKey = row => spanKey({...row,span_id:row.parent_span_id});
const serviceNode = service => ({id:'service:'+service, label:service, kind:'service'});
const UNKNOWN = {id:'external:unidentified',label:'Unidentified HTTP destination',kind:'unidentified'};
const isHttpClient = row => row.span_kind==='CLIENT'&&row.http_method&&!row.db_system;
// A 4xx answer can be a correct response (wrong password, missing page), so it is
// counted apart from failures: 5xx answers and calls that failed without a status.
const statusOf = (row,peer) => peer?.http_status??row.http_status??null;
const failed = (row,status) => status!=null ? status>=500 : row.span_error===true||row.operation_status==='error';

function serviceMapReport(rows, service) {
  const index=new Map(rows.map(row=>[spanKey(row),row]));
  const servers=new Map();
  const missingParents=rows.filter(row=>row.parent_span_id&&!index.has(parentKey(row))).length;
  for(const row of rows){
    if(row.span_kind!=='SERVER'||!row.http_method||!row.parent_span_id) continue;
    const key=parentKey(row);
    if(!servers.has(key)) servers.set(key,[]);
    servers.get(key).push(row);
  }
  // Two instrumented client libraries can report one call as nested spans. The
  // inner span is the call; its wrapper would count the same work twice.
  const wrappers=new Set(rows.filter(isHttpClient).filter(row=>{
    const parent=index.get(parentKey(row));
    return parent&&isHttpClient(parent)&&parent.service_name===row.service_name&&!servers.has(parentKey(row));
  }).map(parentKey));

  const nodes=new Map(), links=new Map();
  let unidentified=0, ambiguous=0;
  function record(from, to, row, evidence, peer=null){
    if(service && from.id!=='service:'+service && to.id!=='service:'+service) return;
    nodes.set(from.id,from); nodes.set(to.id,to);
    const id=JSON.stringify([from.id,to.id,evidence]);
    if(!links.has(id)) links.set(id,{id,from:from.id,to:to.id,evidence,rows:[],client_error_count:0,traces:new Set(),error_traces:new Set(),endpoints:new Set(),operations:new Set(),last_seen_at:null});
    const link=links.get(id);
    const status=row.http_method?statusOf(row,peer):null, failure=failed(row,status);
    if(status>=400&&status<500) link.client_error_count++;
    link.rows.push({...row,span_error:failure,operation_status:failure?'error':status!=null?'ok':row.operation_status});
    // Keep failing requests among the examples: they are the useful ones to open.
    if(failure&&link.error_traces.size<5) link.error_traces.add(row.trace_id);
    if(link.traces.size<5) link.traces.add(row.trace_id);
    const incoming=relatedRequest(row,index);
    const route=peer?.http_route||row.http_route||incoming?.http_route;
    if(route&&link.endpoints.size<12) link.endpoints.add(route);
    if(row.db_operation&&link.operations.size<12) link.operations.add(row.db_operation);
    if(!link.last_seen_at || Date.parse(row.started_at)>Date.parse(link.last_seen_at)) link.last_seen_at=row.started_at;
  }

  for(const row of rows){
    if(row.span_kind==='SERVER'&&(!service||service===row.service_name)){
      const node=serviceNode(row.service_name); nodes.set(node.id,node);
    }
    if(!isHttpClient(row)||wrappers.has(spanKey(row))) continue;
    const children=servers.get(spanKey(row))||[];
    const from=serviceNode(row.service_name);
    if(children.length===1){
      const [child]=children;
      record(from,serviceNode(child.service_name),row,'paired_http',child);
    }else if(!children.length&&row.peer_name){
      record(from,{id:'external:'+row.peer_name,label:row.peer_name,kind:'external'},row,'named_http');
    }else{
      if(!service||service===row.service_name){unidentified++;if(children.length>1)ambiguous++;}
      record(from,UNKNOWN,row,'unidentified_http');
    }
  }
  for(const row of classifyDatabase(rows).physical){
    const isCache=row.db_system==='redis';
    record(serviceNode(row.service_name),{id:'db-system:'+row.db_system,label:row.db_system,kind:isCache?'cache':'database'},row,'db_client');
  }

  const edges=[...links.values()].map(({rows:observations,traces,error_traces,endpoints,operations,...link})=>({
    ...link,...aggregateDatabase(observations),traces:[...new Set([...error_traces,...traces])].slice(0,5),error_traces:[...error_traces],endpoints:[...endpoints],operations:[...operations],
  })).sort((a,b)=>b.count-a.count||a.id.localeCompare(b.id));
  // What each service handled, from its own incoming request spans.
  const handled=new Map();
  for(const row of rows) if(row.span_kind==='SERVER'&&row.http_method&&nodes.has('service:'+row.service_name)){
    const id='service:'+row.service_name;
    if(!handled.has(id)) handled.set(id,[]);
    const failure=failed(row,row.http_status);
    handled.get(id).push({...row,span_error:failure,operation_status:failure?'error':row.http_status!=null?'ok':row.operation_status});
  }
  for(const [id,requests] of handled){
    const {count,average_ms,p95_ms,recorded_error_count,recorded_error_rate,insufficient_data}=aggregateDatabase(requests);
    nodes.set(id,{...nodes.get(id),requests:{count,average_ms,p95_ms,recorded_error_count,recorded_error_rate,insufficient_data,
      client_error_count:requests.filter(row=>row.http_status>=400&&row.http_status<500).length,
      last_seen_at:requests.reduce((last,row)=>!last||Date.parse(row.started_at)>Date.parse(last)?row.started_at:last,null)}});
  }
  const shown=edges.slice(0,100), visible=new Set(shown.flatMap(edge=>[edge.from,edge.to]));
  const orderedNodes=[...nodes.values()].sort((a,b)=>a.id.localeCompare(b.id));
  const shownNodes=orderedNodes.filter(node=>visible.has(node.id));
  shownNodes.push(...orderedNodes.filter(node=>!visible.has(node.id)).slice(0,Math.max(0,200-shownNodes.length)));
  return {nodes:shownNodes,edges:shown,missing_parents:missingParents,unidentified_http:unidentified,
    ambiguous_http:ambiguous,omitted_edges:edges.length-shown.length,omitted_nodes:orderedNodes.length-shownNodes.length};
}

module.exports={serviceMapReport};
