import { visitorKeys } from "oxc-parser";
import type {
  Node,
  TSType,
  TSTypeAliasDeclaration,
  TSTypeParameter,
} from "oxc-parser";

type TypeBinding = TSTypeAliasDeclaration | TSTypeParameter | null;

export interface TypeBindings {
  readonly scopes: WeakMap<Node, Map<string, TypeBinding>>;
  readonly parents: WeakMap<Node, Node>;
}

interface AliasExpansion {
  readonly declaration: TSTypeAliasDeclaration;
  readonly arguments: ReadonlyMap<TSTypeParameter, TypeInput>;
  readonly outer?: AliasExpansion | undefined;
}

interface TypeInput {
  readonly type: TSType;
  readonly expansion?: AliasExpansion | undefined;
}

const isAstNode = (value: unknown): value is Node => {
  if (value === null) {
    return false;
  }

  const boxed = new Object(value);

  return (
    value === boxed &&
    Object.prototype.toString.call(boxed) === "[object Object]" &&
    "type" in boxed
  );
};

export const children = (node: Node): Node[] => {
  const result: Node[] = [];

  for (const key of visitorKeys[node.type] ?? []) {
    const child: unknown = Object.getOwnPropertyDescriptor(node, key)?.value;

    if (Array.isArray(child)) {
      for (const entry of child) {
        if (isAstNode(entry)) {
          result.push(entry);
        }
      }
    } else if (isAstNode(child)) {
      result.push(child);
    }
  }

  return result;
};

export const walk = (
  node: Node,
  visit: (node: Node, ancestors: readonly Node[]) => void,
  ancestors: Node[] = []
): void => {
  visit(node, ancestors);
  ancestors.push(node);

  for (const child of children(node)) {
    walk(child, visit, ancestors);
  }

  ancestors.pop();
};

const isAliasScope = ({ type }: Node): boolean =>
  type === "Program" ||
  type === "BlockStatement" ||
  type === "TSModuleBlock" ||
  type === "SwitchStatement";

export const collectTypeBindings = (program: Node): TypeBindings => {
  const scopes = new WeakMap<Node, Map<string, TypeBinding>>();
  const parents = new WeakMap<Node, Node>();

  const bind = (
    scope: Node | undefined,
    name: string,
    binding: TypeBinding
  ): void => {
    if (!scope) {
      return;
    }

    let entries = scopes.get(scope);

    if (!entries) {
      entries = new Map();
      scopes.set(scope, entries);
    }

    entries.set(name, binding);
  };

  walk(program, (node, ancestors) => {
    const parent = ancestors.at(-1);

    if (parent) {
      parents.set(node, parent);
    }

    if (
      node.type === "TSTypeParameter" &&
      parent?.type === "TSTypeParameterDeclaration"
    ) {
      bind(ancestors.at(-2), node.name.name, node);
    } else if (node.type === "TSTypeAliasDeclaration") {
      bind(ancestors.findLast(isAliasScope), node.id.name, node);
    } else if (
      (node.type === "TSInterfaceDeclaration" ||
        node.type === "ClassDeclaration" ||
        node.type === "TSEnumDeclaration" ||
        node.type === "TSImportEqualsDeclaration") &&
      node.id
    ) {
      bind(ancestors.findLast(isAliasScope), node.id.name, null);
    }
  });

  return { scopes, parents };
};

const resolveBinding = (
  node: Node,
  name: string,
  { scopes, parents }: TypeBindings
): TypeBinding | undefined => {
  for (let scope: Node | undefined = node; scope; scope = parents.get(scope)) {
    const binding = scopes.get(scope)?.get(name);

    if (binding !== undefined) {
      return binding;
    }
  }

  return undefined;
};

const isExpanding = (
  alias: TSTypeAliasDeclaration,
  expansion: AliasExpansion | undefined
): boolean => {
  for (let frame = expansion; frame; frame = frame.outer) {
    if (frame.declaration === alias) {
      return true;
    }
  }

  return false;
};

const buildAliasFrame = (
  binding: Extract<TypeBinding, { type: "TSTypeAliasDeclaration" }>,
  args: readonly TSType[] | undefined,
  expansion: AliasExpansion | undefined
): AliasExpansion => {
  const argumentsByParameter = new Map<TSTypeParameter, TypeInput>();

  const frame: AliasExpansion = {
    declaration: binding,
    arguments: argumentsByParameter,
    outer: expansion,
  };

  for (const [index, parameter] of (
    binding.typeParameters?.params ?? []
  ).entries()) {
    const arg = args?.[index];

    if (arg) {
      argumentsByParameter.set(parameter, { type: arg, expansion });
    } else if (parameter.default) {
      argumentsByParameter.set(parameter, {
        type: parameter.default,
        expansion: frame,
      });
    }
  }

  return frame;
};

const expandTypeReference = (
  current: Extract<TSType, { type: "TSTypeReference" }>,
  expansion: AliasExpansion | undefined,
  bindings: TypeBindings,
  throughPromise: boolean,
  pending: TypeInput[]
): void => {
  if (current.typeName.type !== "Identifier") {
    return;
  }

  const { name } = current.typeName;
  const binding = resolveBinding(current, name, bindings);
  const args = current.typeArguments?.params;

  if (binding?.type === "TSTypeParameter") {
    for (let frame = expansion; frame; frame = frame.outer) {
      const argument = frame.arguments.get(binding);

      if (argument) {
        pending.push(argument);
        break;
      }
    }

    return;
  }

  if (
    binding?.type === "TSTypeAliasDeclaration" &&
    !isExpanding(binding, expansion)
  ) {
    const frame = buildAliasFrame(binding, args, expansion);
    pending.push({ type: binding.typeAnnotation, expansion: frame });

    return;
  }

  if (
    binding === undefined &&
    throughPromise &&
    args?.[0] &&
    (name === "Promise" || name === "PromiseLike")
  ) {
    pending.push({ type: args[0], expansion });
  }
};

export const resolvesTo = (
  type: TSType,
  bindings: TypeBindings,
  matches: (type: TSType) => boolean,
  throughPromise = false
): boolean => {
  const pending: TypeInput[] = [{ type }];
  const seen = new Map<TSType, Set<AliasExpansion | undefined>>();

  while (pending.length) {
    const input = pending.pop();

    if (!input) {
      break;
    }

    const { type: current, expansion } = input;
    let frames = seen.get(current);

    if (!frames) {
      frames = new Set();
      seen.set(current, frames);
    }

    if (frames.has(expansion)) {
      continue;
    }

    frames.add(expansion);

    if (matches(current)) {
      return true;
    }

    if (current.type === "TSParenthesizedType") {
      pending.push({ type: current.typeAnnotation, expansion });
    } else if (current.type === "TSUnionType") {
      for (const member of current.types) {
        pending.push({ type: member, expansion });
      }
    } else if (current.type === "TSTypeReference") {
      expandTypeReference(
        current,
        expansion,
        bindings,
        throughPromise,
        pending
      );
    }
  }

  return false;
};
