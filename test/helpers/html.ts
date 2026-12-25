import { parse } from "parse5";

// A minimal DOM tree over parse5 to check the HTML report by structure, not appearance.
export type Node = {
  readonly nodeName: string;
  readonly value?: string;
  readonly attrs?: readonly { readonly name: string; readonly value: string }[];
  readonly childNodes?: readonly Node[];
};

export const parseHtml = (html: string): Node => parse(html) as unknown as Node;

export function descendants(node: Node): readonly Node[] {
  return (node.childNodes ?? []).flatMap((child) => [child, ...descendants(child)]);
}

export const attr = (node: Node, name: string): string | undefined => node.attrs?.find((entry) => entry.name === name)?.value;

export const hasClass = (node: Node, name: string): boolean => (attr(node, "class") ?? "").split(/\s+/).includes(name);

export const text = (node: Node): string =>
  node.nodeName === "#text" ? (node.value ?? "") : (node.childNodes ?? []).map(text).join("");

export const findAll = (root: Node, predicate: (node: Node) => boolean): readonly Node[] => descendants(root).filter(predicate);

export const byTag = (root: Node, tag: string): readonly Node[] => findAll(root, (node) => node.nodeName === tag);
