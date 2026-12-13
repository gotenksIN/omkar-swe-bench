/**
 * @typedef {{
 *   type: string;
 *   name?: string;
 *   value?: string | number | boolean | null;
 *   computed?: boolean;
 *   operator?: string;
 *   key?: AstNode;
 *   object?: AstNode;
 *   property?: AstNode;
 *   callee?: AstNode;
 *   left?: AstNode;
 *   argument?: AstNode | null;
 *   arguments?: AstNode[];
 *   parent?: AstNode;
 *   typeAnnotation?: AstNode;
 *   elementType?: AstNode;
 *   elementTypes?: AstNode[];
 *   typeArguments?: { params?: AstNode[] };
 *   typeParameters?: { params?: AstNode[] };
 *   objectType?: AstNode;
 *   indexType?: AstNode;
 *   types?: AstNode[];
 * }} AstNode
 *
 * @typedef {{
 *   report: (descriptor: { node: AstNode; messageId: string }) => void;
 * }} RuleContext
 */

/** @param {AstNode} node @returns {boolean} */
const isCauseProperty = (node) => {
  const { key, computed } = node;

  if (!key) {
    return false;
  }

  if (computed !== true && key.type === "Identifier") {
    return key.name === "cause";
  }

  if (key.type === "Literal") {
    return key.value === "cause";
  }

  return false;
};

/** @param {AstNode | undefined} typeNode @returns {boolean} */
const containsUnknown = (typeNode) => {
  if (!typeNode) {
    return false;
  }

  if (typeNode.type === "TSUnknownKeyword") {
    return true;
  }

  if (
    typeNode.type === "TSParenthesizedType" ||
    typeNode.type === "TSTypeOperator" ||
    typeNode.type === "TSOptionalType" ||
    typeNode.type === "TSRestType"
  ) {
    return containsUnknown(typeNode.typeAnnotation);
  }

  if (typeNode.type === "TSArrayType") {
    return containsUnknown(typeNode.elementType);
  }

  if (typeNode.type === "TSTupleType") {
    return (
      Array.isArray(typeNode.elementTypes) &&
      typeNode.elementTypes.some((member) => containsUnknown(member))
    );
  }

  if (typeNode.type === "TSTypeReference") {
    const params =
      typeNode.typeArguments?.params ?? typeNode.typeParameters?.params;

    return (
      Array.isArray(params) && params.some((param) => containsUnknown(param))
    );
  }

  if (typeNode.type === "TSIndexedAccessType") {
    return (
      containsUnknown(typeNode.objectType) ||
      containsUnknown(typeNode.indexType)
    );
  }

  if (
    typeNode.type === "TSUnionType" ||
    typeNode.type === "TSIntersectionType"
  ) {
    return (
      Array.isArray(typeNode.types) &&
      typeNode.types.some((member) => containsUnknown(member))
    );
  }

  return false;
};

/** @param {AstNode | undefined} callee @returns {boolean} */
const isTestCallee = (callee) => {
  if (!callee) {
    return false;
  }

  if (callee.type === "Identifier") {
    return callee.name === "test" || callee.name === "it";
  }

  if (callee.type === "MemberExpression") {
    return isTestCallee(callee.object);
  }

  if (callee.type === "CallExpression") {
    return isTestCallee(callee.callee);
  }

  return false;
};

/** @param {AstNode} fnNode @returns {boolean} */
const isDirectTestCallback = (fnNode) => {
  const { parent } = fnNode;

  if (
    !parent ||
    parent.type !== "CallExpression" ||
    !Array.isArray(parent.arguments) ||
    !parent.arguments.includes(fnNode)
  ) {
    return false;
  }

  return isTestCallee(parent.callee);
};

/** @param {AstNode | undefined | null} node @returns {boolean} */
const isProcessEnv = (node) =>
  Boolean(
    node &&
    node.type === "MemberExpression" &&
    node.computed !== true &&
    node.object?.type === "Identifier" &&
    node.object.name === "process" &&
    node.property?.type === "Identifier" &&
    node.property.name === "env"
  );

/** @param {AstNode | undefined | null} node @returns {boolean} */
const isProcessEnvMember = (node) =>
  Boolean(
    node && node.type === "MemberExpression" && isProcessEnv(node.object)
  );

/** @param {AstNode | undefined} callee @returns {boolean} */
const isEnvMutationCall = (callee) => {
  if (
    !callee ||
    callee.type !== "MemberExpression" ||
    callee.computed === true ||
    callee.object?.type !== "Identifier" ||
    callee.property?.type !== "Identifier"
  ) {
    return false;
  }

  return (
    (callee.object.name === "Reflect" &&
      (callee.property.name === "deleteProperty" ||
        callee.property.name === "set")) ||
    (callee.object.name === "Object" &&
      (callee.property.name === "assign" ||
        callee.property.name === "defineProperty" ||
        callee.property.name === "defineProperties"))
  );
};

/** @param {RuleContext} context @param {AstNode} node @returns {void} */
const checkUnknownProperty = (context, node) => {
  const typeNode = node.typeAnnotation?.typeAnnotation;

  if (typeNode && !isCauseProperty(node) && containsUnknown(typeNode)) {
    context.report({
      node: typeNode,
      messageId: "noUnknownProperty",
    });
  }
};

export default {
  meta: {
    name: "repo",
  },
  rules: {
    "no-unknown-property-types": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow unknown in property signatures and class field annotations outside cause.",
        },
        messages: {
          noUnknownProperty:
            "Use a concrete domain type or JsonValue from src/util/json.ts instead of unknown on properties (except cause: unknown).",
        },
      },
      /** @param {RuleContext} context Oxlint rule context. */
      createOnce: (context) => ({
        /** @param {AstNode} node Property signature node. */
        TSPropertySignature: (node) => {
          checkUnknownProperty(context, node);
        },
        /** @param {AstNode} node Class property definition node. */
        PropertyDefinition: (node) => {
          checkUnknownProperty(context, node);
        },
      }),
    },
    "no-test-silent-early-return": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow conditional bare return statements inside test callbacks.",
        },
        messages: {
          noSilentEarlyReturn:
            "Throw an explicit Error instead of silently returning early from a test callback.",
        },
      },
      /** @param {RuleContext} context Oxlint rule context. */
      createOnce: (context) => ({
        /** @param {AstNode} node Return statement node. */
        ReturnStatement: (node) => {
          if (node.argument !== null) {
            return;
          }

          let current = node.parent;
          let sawIf = false;

          while (current) {
            if (current.type === "IfStatement") {
              sawIf = true;
            }

            if (
              current.type === "ArrowFunctionExpression" ||
              current.type === "FunctionExpression" ||
              current.type === "FunctionDeclaration"
            ) {
              if (sawIf && isDirectTestCallback(current)) {
                context.report({
                  node,
                  messageId: "noSilentEarlyReturn",
                });
              }

              return;
            }

            current = current.parent;
          }
        },
      }),
    },
    "no-direct-process-env-mutation": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Disallow direct mutation of process.env outside tests/helpers/env.ts.",
        },
        messages: {
          noDirectEnvMutation:
            "Use overrideEnv or snapshotEnv from tests/helpers/env.ts instead of mutating process.env directly.",
        },
      },
      /** @param {RuleContext} context Oxlint rule context. */
      createOnce: (context) => ({
        /** @param {AstNode} node Assignment expression node. */
        AssignmentExpression: (node) => {
          if (isProcessEnv(node.left) || isProcessEnvMember(node.left)) {
            context.report({
              node,
              messageId: "noDirectEnvMutation",
            });
          }
        },
        /** @param {AstNode} node Unary expression node. */
        UnaryExpression: (node) => {
          if (node.operator === "delete" && isProcessEnvMember(node.argument)) {
            context.report({
              node,
              messageId: "noDirectEnvMutation",
            });
          }
        },
        /** @param {AstNode} node Call expression node. */
        CallExpression: (node) => {
          if (
            isEnvMutationCall(node.callee) &&
            Array.isArray(node.arguments) &&
            node.arguments.length > 0 &&
            isProcessEnv(node.arguments[0])
          ) {
            context.report({
              node,
              messageId: "noDirectEnvMutation",
            });
          }
        },
      }),
    },
  },
};
