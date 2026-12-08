// The Projects v2 board move: find the issue's item, find the status field's
// option by name, then set it. GraphQL only; the REST label path is enough when
// no board is configured.

import { errorText, requestJson } from '../http.mjs';

const ITEM_QUERY = `
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issue(number:$number){
      projectItems(first:20){ nodes { id project { number } } }
    }
  }
}`;

const FIELD_QUERY = (fieldName) => `
query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    projectV2(number:$number){
      id
      field(name:"${fieldName}"){ ... on ProjectV2SingleSelectField { id name options { id name } } }
    }
  }
}`;

const MOVE = `
mutation($project:ID!,$item:ID!,$field:ID!,$option:String!){
  updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,value:{singleSelectOptionId:$option}}){
    projectV2Item { id }
  }
}`;

export async function moveProjectCard({
  owner,
  name,
  number,
  optionName,
  statusField,
  projectNumber,
  headers,
  fetchImpl,
  graphqlBase,
}) {
  if (!optionName) return { ok: true, skipped: true };

  const items = await requestJson(graphqlBase, {
    method: 'POST',
    headers,
    fetchImpl,
    body: { query: ITEM_QUERY, variables: { owner, name, number } },
  });
  if (!items.ok) return { ok: false, error: errorText(items, 'could not read the board item') };
  const nodes = items.body?.data?.repository?.issue?.projectItems?.nodes ?? [];
  const item = nodes.find((n) => Number(n?.project?.number) === Number(projectNumber));
  if (!item?.id) return { ok: false, error: 'that issue is not on the configured board' };

  const fields = await requestJson(graphqlBase, {
    method: 'POST',
    headers,
    fetchImpl,
    body: { query: FIELD_QUERY(statusField), variables: { owner, name, number: projectNumber } },
  });
  if (!fields.ok) return { ok: false, error: errorText(fields, 'could not read the board columns') };
  const board = fields.body?.data?.repository?.projectV2;
  const option = (board?.field?.options ?? []).find((o) => o.name === optionName);
  if (!board?.id || !board?.field?.id || !option?.id) {
    return { ok: false, error: `no "${optionName}" column on "${statusField}"` };
  }

  const moved = await requestJson(graphqlBase, {
    method: 'POST',
    headers,
    fetchImpl,
    body: {
      query: MOVE,
      variables: { project: board.id, item: item.id, field: board.field.id, option: option.id },
    },
  });
  if (!moved.ok) return { ok: false, error: errorText(moved, 'could not move the board card') };
  if (moved.body?.errors?.length) {
    return { ok: false, error: String(moved.body.errors[0]?.message ?? 'board move failed') };
  }
  return { ok: true };
}
