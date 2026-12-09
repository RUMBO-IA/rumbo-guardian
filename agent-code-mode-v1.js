/* RUMBO Code Mode V1: schema-on-demand, host-mediated, fail-closed. */
'use strict';
const crypto = require('node:crypto');
const Runtime = require('./agent-capability-runtime-v5.js');
const { canonicalizeJcs } = require('./jcs-canonicalize-v8.js');
const MAX_CODE_BYTES = 64 * 1024;
const MAX_SCHEMA_BYTES = 256 * 1024;
function normalizeSensitiveKey(value){return String(value).toLowerCase().replace(/[^a-z0-9]/g,'');}
const SECRET_FIELD_MARKERS = Object.freeze(['password','passwd','token','secret','cookie','api_key','apikey','authorization','credential','private_key','access_key'].map(normalizeSensitiveKey));
function isRecord(value){if(!value||typeof value!=='object'||Array.isArray(value))return false;const p=Object.getPrototypeOf(value);return p===Object.prototype||p===null;}
function secretFieldPath(value,path='$',seen=new Set()){if(value===null||typeof value!=='object')return null;if(seen.has(value))return `${path}:cyclic_value`;seen.add(value);try{if(Array.isArray(value)){for(let i=0;i<value.length;i++){const f=secretFieldPath(value[i],`${path}[${i}]`,seen);if(f)return f;}return null;}for(const key of Object.keys(value)){const normalized=normalizeSensitiveKey(key);if(SECRET_FIELD_MARKERS.some(m=>normalized.includes(m)))return `${path}.${key}:secret_field_rejected`;const d=Object.getOwnPropertyDescriptor(value,key);if(!d||typeof d.get==='function'||typeof d.set==='function')return `${path}.${key}:accessor_property`;const f=secretFieldPath(d.value,`${path}.${key}`,seen);if(f)return f;}return null;}finally{seen.delete(value);}}
function deny(stage,reason){return JSON.stringify({decision:'DENY',stage,reason,executed:false,invocationAttempted:false,effectOutcome:'NOT_ATTEMPTED',receipt:null});}

function validateSchemaValue(value,schema,path,depth,options={}){
  path = path === undefined ? '$' : path;
  depth = depth === undefined ? 0 : depth;
  if(depth>64)return path+':schema_depth_exceeded';
  if(!isRecord(schema))return path+':invalid_schema';
  if(options.allowUnconstrained===true&&Object.keys(schema).length===0)return null;
  const allowed=new Set(['type','properties','required','additionalProperties','items','enum','const','minLength','maxLength','minimum','maximum','minItems','maxItems','description','title','$schema']);
  for(const key of Object.keys(schema))if(!allowed.has(key))return path+':unsupported_schema_keyword:'+key;
  if(Object.prototype.hasOwnProperty.call(schema,'const')&&canonicalizeJcs(value)!==canonicalizeJcs(schema.const))return path+':const_mismatch';
  if(Array.isArray(schema.enum)){const canonicalValue=canonicalizeJcs(value);const canonicalChoices=options.enumCache&&options.enumCache.get(schema);if(canonicalChoices?!canonicalChoices.has(canonicalValue):!schema.enum.some(x=>canonicalValue===canonicalizeJcs(x)))return path+':enum_mismatch';}
  const type=schema.type;
  if(typeof type!=='string')return path+':explicit_type_required';
  if(type==='array'&&!isRecord(schema.items))return path+':array_items_schema_required';
  if(type==='object'&&((schema.properties!==undefined&&!isRecord(schema.properties))||(schema.additionalProperties!==false&&schema.additionalProperties!==true&&!isRecord(schema.additionalProperties))))return path+':object_schema_must_be_closed';
  if(typeof type==='string'){
    const valid=type==='object'?isRecord(value):type==='array'?Array.isArray(value):type==='string'?typeof value==='string':type==='number'?typeof value==='number'&&Number.isFinite(value):type==='integer'?typeof value==='number'&&Number.isSafeInteger(value):type==='boolean'?typeof value==='boolean':type==='null'?value===null:false;
    if(!valid)return path+':type_mismatch:'+type;
  }else if(type!==undefined)return path+':unsupported_schema_type';
  if(typeof value==='string'){if(Number.isInteger(schema.minLength)&&value.length<schema.minLength)return path+':min_length';if(Number.isInteger(schema.maxLength)&&value.length>schema.maxLength)return path+':max_length';}
  if(typeof value==='number'){if(typeof schema.minimum==='number'&&value<schema.minimum)return path+':minimum';if(typeof schema.maximum==='number'&&value>schema.maximum)return path+':maximum';}
  if(Array.isArray(value)){if(Number.isInteger(schema.minItems)&&value.length<schema.minItems)return path+':min_items';if(Number.isInteger(schema.maxItems)&&value.length>schema.maxItems)return path+':max_items';if(schema.items!==undefined)for(let i=0;i<value.length;i++){const error=validateSchemaValue(value[i],schema.items,path+'['+i+']',depth+1,options);if(error)return error;}}
  if(isRecord(value)){
    const properties=schema.properties===undefined?Object.create(null):schema.properties;
    if(!isRecord(properties))return path+':invalid_properties_schema';
    const required=schema.required===undefined?[]:schema.required;
    if(!Array.isArray(required)||!required.every(x=>typeof x==='string')||new Set(required).size!==required.length)return path+':invalid_required_schema';
    for(const key of required)if(!Object.prototype.hasOwnProperty.call(value,key))return path+'.'+key+':required';
    for(const key of Object.keys(value)){if(Object.prototype.hasOwnProperty.call(properties,key)){const error=validateSchemaValue(value[key],properties[key],path+'.'+key,depth+1,options);if(error)return error;}else if(schema.additionalProperties===false)return path+'.'+key+':additional_property';else if(isRecord(schema.additionalProperties)){const error=validateSchemaValue(value[key],schema.additionalProperties,path+'.'+key,depth+1,options);if(error)return error;}}
  }
  return null;
}

function validateSchemaDefinition(schema,path='$schema',depth=0,allowUnconstrained=false){
  if(depth>64)return path+':schema_depth_exceeded';
  if(!isRecord(schema))return path+':invalid_schema';
  if(allowUnconstrained&&Object.keys(schema).length===0)return null;
  const allowed=new Set(['type','properties','required','additionalProperties','items','enum','const','minLength','maxLength','minimum','maximum','minItems','maxItems','description','title','$schema']);
  for(const key of Object.keys(schema))if(!allowed.has(key))return path+':unsupported_schema_keyword:'+key;
  const supportedTypes=new Set(['object','array','string','number','integer','boolean','null']);
  if(!supportedTypes.has(schema.type))return path+':unsupported_or_missing_schema_type';
  if(schema.type==='object'){
    if(schema.properties!==undefined&&!isRecord(schema.properties))return path+':invalid_properties_schema';
    if(schema.required!==undefined&&(!Array.isArray(schema.required)||!schema.required.every(x=>typeof x==='string')||new Set(schema.required).size!==schema.required.length))return path+':invalid_required_schema';
    if(schema.required&&schema.properties&&(schema.additionalProperties===undefined||schema.additionalProperties===false))for(const key of schema.required)if(!Object.prototype.hasOwnProperty.call(schema.properties,key))return path+'.'+key+':required_property_not_declared';
    if(schema.additionalProperties!==undefined&&typeof schema.additionalProperties!=='boolean'&&!isRecord(schema.additionalProperties))return path+':invalid_additional_properties_schema';
    if(schema.properties)for(const [key,child] of Object.entries(schema.properties)){const error=validateSchemaDefinition(child,path+'.properties.'+key,depth+1,allowUnconstrained);if(error)return error;}
    if(isRecord(schema.additionalProperties)){const error=validateSchemaDefinition(schema.additionalProperties,path+'.additionalProperties',depth+1,allowUnconstrained);if(error)return error;}
  }
  if(schema.type==='array'){
    if(!isRecord(schema.items))return path+':array_items_schema_required';
    const error=validateSchemaDefinition(schema.items,path+'.items',depth+1,allowUnconstrained);if(error)return error;
  }else if(schema.items!==undefined)return path+':items_only_valid_for_array';
  return null;
}
function cacheSchemaEnums(schema,cache,depth=0){
  if(depth>64||!isRecord(schema))return;
  if(Array.isArray(schema.enum))cache.set(schema,new Set(schema.enum.map(canonicalizeJcs)));
  if(isRecord(schema.properties))for(const child of Object.values(schema.properties))cacheSchemaEnums(child,cache,depth+1);
  if(isRecord(schema.items))cacheSchemaEnums(schema.items,cache,depth+1);
  if(isRecord(schema.additionalProperties))cacheSchemaEnums(schema.additionalProperties,cache,depth+1);
}
let sandboxAdmissionBusy=false;
function createCatalog(dispatcher,toolCatalog){
  if(!dispatcher||typeof dispatcher.listTools!=='function'||typeof dispatcher.dispatch!=='function')throw new Error('dispatcher_required');
  if(!Array.isArray(toolCatalog))throw new Error('tool_catalog_required');
  Runtime.assertDataOnly(toolCatalog);
  const registered=dispatcher.listTools();
  if(!Array.isArray(registered))throw new Error('dispatcher_tool_list_invalid');
  const registeredByName=new Map();
  for(const tool of registered){if(!isRecord(tool)||typeof tool.name!=='string'||!tool.name||typeof tool.effect!=='string'||!tool.effect)throw new Error('dispatcher_tool_definition_invalid');if(registeredByName.has(tool.name))throw new Error('duplicate_dispatcher_tool');registeredByName.set(tool.name,tool);}
  const catalog=new Map();
  for(const item of toolCatalog){
    if(!isRecord(item)||typeof item.name!=='string'||!item.name||typeof item.effect!=='string'||!item.effect)throw new Error('tool_catalog_entry_invalid');
    if(catalog.has(item.name))throw new Error('duplicate_catalog_tool');
    if(item.title!==undefined&&(typeof item.title!=='string'||!item.title.trim()||Buffer.byteLength(item.title,'utf8')>4096))throw new Error('tool_title_invalid');
    if(item.description!==undefined&&(typeof item.description!=='string'||!item.description.trim()||Buffer.byteLength(item.description,'utf8')>8192))throw new Error('tool_description_invalid');
    if(item.annotations!==undefined&&!isRecord(item.annotations))throw new Error('tool_annotations_invalid');
    if(!Object.prototype.hasOwnProperty.call(item,'inputSchema')||!isRecord(item.inputSchema))throw new Error('tool_input_schema_required');
    if(item.inputSchema.type!=='object')throw new Error('tool_input_schema_must_be_object');
    const inputSchemaError=validateSchemaDefinition(item.inputSchema,'$inputSchema');
    if(inputSchemaError)throw new Error('tool_input_schema_invalid:'+inputSchemaError);
    if(!isRecord(item.inputSchema.properties)||(item.inputSchema.additionalProperties!==false&&!isRecord(item.inputSchema.additionalProperties)))throw new Error('tool_input_schema_must_be_closed');
    if(item.outputSchema!==undefined&&!isRecord(item.outputSchema))throw new Error('tool_output_schema_invalid');
    if(item.outputSchema!==undefined){const outputSchemaError=validateSchemaDefinition(item.outputSchema,'$outputSchema',0,true);if(outputSchemaError)throw new Error('tool_output_schema_invalid:'+outputSchemaError);}
    const registeredTool=registeredByName.get(item.name);
    if(!registeredTool)throw new Error('catalog_tool_not_registered');
    if(registeredTool.effect!==item.effect)throw new Error('catalog_effect_mismatch');
    const secretPath=secretFieldPath({inputSchema:item.inputSchema,...(item.outputSchema?{outputSchema:item.outputSchema}:{})});
    if(secretPath)throw new Error('tool_schema_'+secretPath);
    const descriptor={name:item.name,effect:item.effect,...(item.title!==undefined?{title:item.title}:{}),...(item.description!==undefined?{description:item.description}:{}),...(item.annotations!==undefined?{annotations:Runtime.cloneData(item.annotations)}:{}),inputSchema:Runtime.cloneData(item.inputSchema),...(item.outputSchema!==undefined?{outputSchema:Runtime.cloneData(item.outputSchema)}:{})};
    const canonical=canonicalizeJcs(descriptor);
    if(Buffer.byteLength(canonical,'utf8')>MAX_SCHEMA_BYTES)throw new Error('tool_schema_too_large');
    descriptor.schemaSha256=crypto.createHash('sha256').update(canonical,'utf8').digest('hex');
    catalog.set(item.name,Object.freeze(descriptor));
  }
  if(catalog.size!==registeredByName.size)throw new Error('tool_catalog_incomplete');
  for(const name of registeredByName.keys())if(!catalog.has(name))throw new Error('tool_schema_missing');
  return catalog;
}
function createCodeModeRuntime(options={}){const catalog=createCatalog(options.dispatcher,options.toolCatalog);const enumCache=new WeakMap();for(const descriptor of catalog.values())cacheSchemaEnums(descriptor.inputSchema,enumCache);const describeToolJson=async raw=>{let req;try{req=Runtime.parseJsonWire(raw,'tool_description_request');}catch(e){return deny('tool_description_wire_validation',String(e.message||e));}if(!isRecord(req)||Object.keys(req).length!==1||typeof req.name!=='string'||!req.name)return deny('tool_description_validation','tool_name_required');const d=catalog.get(req.name);if(!d)return deny('tool_description_lookup','unknown_tool');return JSON.stringify({decision:'ALLOW',stage:'tool_description',metadataTrust:'UNTRUSTED_SCHEMA_METADATA',tool:Runtime.cloneData(d)});};const base=options.sandboxAdapter;const adapter=base?{id:base.id,attest:input=>base.attest(input),run:input=>{const caps=input.capabilities;const wrapped=Object.freeze({...caps,describeToolJson,invokeToolJson:async raw=>{let proposal;try{proposal=Runtime.parseJsonWire(raw,'tool_proposal');}catch(e){return deny('tool_wire_validation',String(e.message||e));}if(!isRecord(proposal))return deny('tool_wire_validation','tool_proposal_must_be_object');const secret=secretFieldPath(proposal.input);if(secret)return deny('tool_input_secret_guard',secret);const descriptor=catalog.get(proposal.tool);if(!descriptor)return deny('tool_wire_validation','unknown_tool');const schemaError=validateSchemaValue(proposal.input,descriptor.inputSchema,'$input',0,{enumCache});if(schemaError)return deny('tool_input_schema_validation',schemaError);return caps.invokeToolJson(raw);}});return base.run({...input,capabilities:wrapped});}}:null;const runtime=Runtime.createCapabilityRuntime({dispatcher:options.dispatcher,sandboxAdapter:adapter,trustedSandboxAdapterIds:options.trustedSandboxAdapterIds,verifySandboxAttestation:options.verifySandboxAttestation});const dispatchProposal=async proposal=>{if(!isRecord(proposal))return{decision:'DENY',stage:'proposal_validation',reason:'proposal_must_be_object',executed:false,invocationAttempted:false,effectOutcome:'NOT_ATTEMPTED',receipt:null};try{Runtime.assertDataOnly(proposal);}catch(e){return{decision:'DENY',stage:'proposal_validation',reason:String(e.message||e),executed:false,invocationAttempted:false,effectOutcome:'NOT_ATTEMPTED',receipt:null};}const descriptor=typeof proposal.tool==='string'?catalog.get(proposal.tool):null;if(!descriptor)return runtime.dispatchProposal(proposal);const secret=secretFieldPath(proposal.input);if(secret)return{decision:'DENY',stage:'tool_input_secret_guard',reason:secret,executed:false,invocationAttempted:false,effectOutcome:'NOT_ATTEMPTED',receipt:null};const schemaError=validateSchemaValue(proposal.input,descriptor.inputSchema,'$input',0,{enumCache});if(schemaError)return{decision:'DENY',stage:'tool_input_schema_validation',reason:schemaError,executed:false,invocationAttempted:false,effectOutcome:'NOT_ATTEMPTED',receipt:null};return runtime.dispatchProposal(proposal);};return Object.freeze({async runCode(req={}){try{Runtime.assertDataOnly(req);}catch(e){return{decision:'DENY',stage:'code_request_validation',reason:String(e.message||e),executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};}if(!isRecord(req)||req.language!=='javascript')return{decision:'DENY',stage:'code_request_validation',reason:'unsupported_language',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(typeof req.code!=='string'||!req.code.trim())return{decision:'DENY',stage:'code_request_validation',reason:'code_required',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(Buffer.byteLength(req.code,'utf8')>MAX_CODE_BYTES)return{decision:'DENY',stage:'code_request_validation',reason:'code_too_large',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};if(!base)return runtime.runUntrustedCode({language:'javascript',code:req.code});if(sandboxAdmissionBusy)return{decision:'DENY',stage:'sandbox_admission',reason:'sandbox_concurrency_limit',executed:false,executionOutcome:'NOT_ATTEMPTED',toolCalls:[]};sandboxAdmissionBusy=true;try{return await runtime.runUntrustedCode({language:'javascript',code:req.code});}finally{sandboxAdmissionBusy=false;}},dispatchProposal,policyVersion:'RUMBO_CODE_MODE_V1',catalogSize:catalog.size});}
module.exports={MAX_CODE_BYTES,MAX_SCHEMA_BYTES,validateSchemaValue,createCodeModeRuntime};