# Manifest format

`apply` and `validate --manifest` read a JSON file. Replace the angle-bracketed values below with the authorized project ID, branch, endpoint ID and snapshot digest before use:

```json
{
  "projectId": "<project-id>",
  "branch": "<branch-name>",
  "operations": [
    {
      "opId": "folder-1",
      "resource": "folder",
      "action": "create",
      "payloadFile": "tmp/folder-1.json"
    },
    {
      "opId": "ep-new",
      "resource": "endpoint",
      "action": "create",
      "dependsOn": ["folder-1"],
      "payloadFile": "tmp/ep-new.json"
    },
    {
      "opId": "ep-old",
      "resource": "endpoint",
      "action": "update",
      "targetId": "<endpoint-id>",
      "stableKey": "GET /example/items",
      "expectedBaselineDigest": "<contractDigest from snapshot>",
      "payloadFile": "tmp/ep-old.json"
    }
  ]
}
```

## Fields

| Field | Meaning |
| --- | --- |
| `opId` | Unique ID. Required. |
| `resource` | `endpoint`, `schema` or `folder`. |
| `action` | `create`, `update`, `delete` or `skip`. `delete` needs separate explicit authorization and is not validated against a schema. |
| `targetId` | Required for `update`/`delete`. May be `{{op:<opId>.id}}`. |
| `dependsOn` | `opId` list. Operations run in dependency waves; one wave runs concurrently. Cycles are rejected. |
| `payloadFile` | JSON body for create/update. Validated with the matching `cli-schema` (`endpoint-create`, `endpoint-update`, `schema-create`, `schema-update`, `folder-create`) or an explicit `schemaKey`. |
| `expectedBaselineDigest` | `contractDigest` captured at planning time. A mismatch blocks the operation and everything that depends on it. |
| `stableKey` | Free text for the record, for example `GET /api/logs`. |

## Placeholders

A created resource's ID can be used by later operations. Inside payload files or `targetId`, write `{{op:<opId>.id}}`. A value that is exactly a placeholder becomes a number when the ID is numeric. Payloads containing placeholders are validated after substitution, right before the write.

Typical use: create a schema folder, create schemas inside it with `"folderId": "{{op:folder-1.id}}"`, then create endpoints that reference those schemas.

## Result states

`planned`, `submitted`, `verified`, `failed`, `unknown`, `blocked`, `skipped`.

- `unknown`: the write timed out or could not be read back. Query the exact target before any retry; never create a duplicate.
- `blocked`: a baseline mismatch or an unsuccessful dependency stopped it. Nothing was written for it.
- Exit code is non-zero if any operation ended `failed`, `unknown` or `blocked`.

`--record <file>` saves the full result, including payload digests and read-back evidence. It never contains tokens. Keep it in an ignored path.
