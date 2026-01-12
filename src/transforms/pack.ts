import * as t from "@babel/types";
import {
	GEN_NODE,
	type NodeSymbol,
	WITH_STATEMENT,
	reservedIdentifiers,
	reservedNodeModuleIdentifiers,
	variableFunctionName,
} from "../constants";
import Obfuscator from "../obfuscator";
import { Order } from "../order";
import Template from "../templates/template";
import {
	isDefiningIdentifier,
	isModifiedIdentifier,
	isVariableIdentifier,
} from "../utils/ast-utils";
import type { PluginArg, PluginObject } from "./plugin";

export interface PackInterface {
	objectName: string;
	mappings: Map<string, string>;
	setterPropsNeeded: Set<string>;
	typeofMappings: Map<string, string>;
}

export default function pack({ Plugin }: PluginArg): PluginObject {
	const me = Plugin(Order.Pack, {
		changeData: {
			globals: 0,
		},
	});

	// RGF functions will re-use parent Pack Interface
	let packInterface = me.obfuscator.parentObfuscator?.packInterface;

	// Create new Pack Interface (root)
	if (!packInterface) {
		packInterface = {
			objectName: me.obfuscator.nameGen.generate(),
			mappings: new Map<string, string>(),
			setterPropsNeeded: new Set<string>(),
			typeofMappings: new Map<string, string>(),
		};
		me.obfuscator.packInterface = packInterface;
	}

	const { objectName, mappings, setterPropsNeeded, typeofMappings } =
		packInterface;

	const prependNodes: t.Statement[] = [];
	const appendNodes: t.Statement[] = [];

	return {
		// Transform identifiers, preserve import statements
		visitor: {
			ImportDeclaration(path) {
				prependNodes.push(path.node);
				path.remove();

				// Ensure bindings are removed -> variable becomes a global -> added to mappings object
				path.scope.crawl();
			},

			// Support export statements by preserving them
			ExportNamedDeclaration(path) {
				// Handle export { a, b } or export { a as b }
				if (path.node.specifiers.length > 0 && !path.node.declaration) {
					appendNodes.push(path.node);
					path.remove();
				}
				// Handle export const/let/var declarations
				else if (path.node.declaration) {
					// Keep the declaration, move export to end
					const declaration = path.node.declaration;
					path.replaceWith(declaration);

					// Create export specifiers for the declaration
					if (t.isVariableDeclaration(declaration)) {
						const specifiers = declaration.declarations
							.map((decl) => {
								if (t.isIdentifier(decl.id)) {
									return t.exportSpecifier(
										t.identifier(decl.id.name),
										t.identifier(decl.id.name),
									);
								}
								return null;
							})
							.filter((s): s is t.ExportSpecifier => s !== null);

						if (specifiers.length > 0) {
							appendNodes.push(t.exportNamedDeclaration(null, specifiers));
						}
					} else if (
						t.isFunctionDeclaration(declaration) ||
						t.isClassDeclaration(declaration)
					) {
						if (declaration.id) {
							appendNodes.push(
								t.exportNamedDeclaration(null, [
									t.exportSpecifier(
										t.identifier(declaration.id.name),
										t.identifier(declaration.id.name),
									),
								]),
							);
						}
					}
				}
				path.scope.crawl();
			},

			ExportDefaultDeclaration(path) {
				// Handle export default
				appendNodes.push(path.node);

				// If it's an identifier, keep it in the code
				if (t.isIdentifier(path.node.declaration)) {
					// Declaration stays, just remove the export wrapper
					path.replaceWith(t.expressionStatement(path.node.declaration));
				} else if (
					t.isFunctionDeclaration(path.node.declaration) ||
					t.isClassDeclaration(path.node.declaration)
				) {
					// Keep the declaration
					path.replaceWith(path.node.declaration);
				} else {
					// For expressions, keep them as statements
					path.replaceWith(
						t.expressionStatement(path.node.declaration as t.Expression),
					);
				}

				path.scope.crawl();
			},

			ExportAllDeclaration(path) {
				// Handle export * from 'module'
				appendNodes.push(path.node);
				path.remove();
				path.scope.crawl();
			},

			Program(path) {
				path.scope.crawl();
			},

			Identifier: {
				exit(path) {
					if (!isVariableIdentifier(path)) return;

					if (isDefiningIdentifier(path)) return;
					if ((path.node as NodeSymbol)[GEN_NODE]) return;
					if ((path.node as NodeSymbol)[WITH_STATEMENT]) return;

					const identifierName = path.node.name;
					if (reservedIdentifiers.has(identifierName)) return;
					if (
						me.options.target === "node" &&
						reservedNodeModuleIdentifiers.has(identifierName)
					) {
						// Allow module.exports and require
					} else {
						if (me.options.globalVariables.has(identifierName)) return;
					}
					if (identifierName === variableFunctionName) return;
					if (identifierName === objectName) return;

					if (!path.scope.hasGlobal(identifierName)) return;
					if (path.scope.hasBinding(identifierName)) return;

					// Check user's custom implementation
					if (!me.computeProbabilityMap(me.options.pack, identifierName))
						return;

					if (
						path.key === "argument" &&
						path.parentPath.isUnaryExpression({ operator: "typeof" })
					) {
						const unaryExpression = path.parentPath;

						let propertyName = typeofMappings.get(identifierName);
						if (!propertyName) {
							propertyName = me.obfuscator.nameGen.generate();
							typeofMappings.set(identifierName, propertyName);
						}

						unaryExpression.replaceWith(
							t.memberExpression(
								t.identifier(objectName),
								t.stringLiteral(propertyName),
								true,
							),
						);
						return;
					}

					let propertyName = mappings.get(identifierName);
					if (!propertyName) {
						propertyName = me.obfuscator.nameGen.generate();
						mappings.set(identifierName, propertyName);
					}

					// Only add setter if the identifier is modified
					if (isModifiedIdentifier(path)) {
						setterPropsNeeded.add(identifierName);
					}

					path.replaceWith(
						t.memberExpression(
							t.identifier(objectName),
							t.stringLiteral(propertyName),
							true,
						),
					);
				},
			},
		},

		// Final AST handler
		// Very last step in the obfuscation process
		finalASTHandler(ast) {
			if (me.obfuscator.parentObfuscator) return ast; // Only for root obfuscator

			// Create object expression
			// Very similar to flatten, maybe refactor to use the same code
			const objectProperties: t.ObjectMethod[] = [];

			me.changeData.globals = mappings.size;

			for (const [identifierName, propertyName] of mappings) {
				// get identifier() { return identifier; }
				objectProperties.push(
					t.objectMethod(
						"get",
						t.stringLiteral(propertyName),
						[],
						t.blockStatement([t.returnStatement(t.identifier(identifierName))]),
					),
				);

				// Only add setter if the identifier is modified
				if (setterPropsNeeded.has(identifierName)) {
					// set identifier(value) { return identifier = value; }
					objectProperties.push(
						t.objectMethod(
							"set",
							t.stringLiteral(propertyName),
							[t.identifier(objectName)],
							t.blockStatement([
								t.returnStatement(
									t.assignmentExpression(
										"=",
										t.identifier(identifierName),
										t.identifier(objectName),
									),
								),
							]),
						),
					);
				}
			}

			// Add typeof mappings
			for (const [identifierName, propertyName] of typeofMappings) {
				// get typeof identifier() { return typeof identifier; }
				objectProperties.push(
					t.objectMethod(
						"get",
						t.stringLiteral(propertyName),
						[],
						t.blockStatement([
							t.returnStatement(
								t.unaryExpression("typeof", t.identifier(identifierName)),
							),
						]),
					),
				);
			}

			const objectExpression = t.objectExpression(objectProperties);

			// Collect all exported identifiers from appendNodes
			const exportedIdentifiers = new Set<string>();
			for (const node of appendNodes) {
				if (t.isExportNamedDeclaration(node)) {
					for (const specifier of node.specifiers) {
						if (
							t.isExportSpecifier(specifier) &&
							t.isIdentifier(specifier.local)
						) {
							exportedIdentifiers.add(specifier.local.name);
						}
					}
				} else if (t.isExportDefaultDeclaration(node)) {
					if (t.isIdentifier(node.declaration)) {
						exportedIdentifiers.add(node.declaration.name);
					}
				}
			}

			// Convert last statement to return an object with exported identifiers (if any)
			const lastStatement = ast.program.body.at(-1);
			if (exportedIdentifiers.size > 0) {
				// Create return object with all exported identifiers
				const returnProperties = Array.from(exportedIdentifiers).map((name) =>
					t.objectProperty(
						t.identifier(name),
						t.identifier(name),
						false,
						true, // shorthand
					),
				);

				const returnStatement = t.returnStatement(
					t.objectExpression(returnProperties),
				);

				// Always append the return statement (don't replace existing code)
				ast.program.body.push(returnStatement);
			} else if (lastStatement && t.isExpressionStatement(lastStatement)) {
				// No exports, preserve last expression as before
				Object.assign(
					lastStatement,
					t.returnStatement(lastStatement.expression),
				);
			}

			const outputCode = Obfuscator.generateCode(ast, {
				...me.obfuscator.options,
				compact: true,
			});

			let newAST: t.File;

			// Check if there's any actual code to pack (skip if only imports/exports)
			const hasActualCode = ast.program.body.length > 0;

			if (
				!hasActualCode &&
				(prependNodes.length > 0 || appendNodes.length > 0)
			) {
				// No actual code to pack, just return imports and exports as-is
				newAST = new Template(`
    {prependNodes}
    {appendNodes}
  `).file({
					prependNodes: prependNodes,
					appendNodes: appendNodes,
				});
			} else if (exportedIdentifiers.size > 0) {
				// Create destructuring pattern
				const properties = Array.from(exportedIdentifiers).map((name) =>
					t.objectProperty(
						t.identifier(name),
						t.identifier(name),
						false,
						true, // shorthand
					),
				);
				const assignmentPattern = t.objectPattern(properties);

				// If we have exports, create: var { a, b } = Function(...)(...);
				newAST = new Template(`
    {prependNodes}
    var {assignmentPattern} = Function({objectName}, {outputCode})({objectExpression});
    {appendNodes}
  `).file({
					objectName: () => t.stringLiteral(objectName),
					outputCode: () => t.stringLiteral(outputCode),
					objectExpression: objectExpression,
					prependNodes: prependNodes,
					assignmentPattern: assignmentPattern,
					appendNodes: appendNodes,
				});
			} else {
				// No exports, use original structure
				newAST = new Template(`
    {prependNodes}
    Function({objectName}, {outputCode})({objectExpression});
    {appendNodes}
  `).file({
					objectName: () => t.stringLiteral(objectName),
					outputCode: () => t.stringLiteral(outputCode),
					objectExpression: objectExpression,
					prependNodes: prependNodes,
					appendNodes: appendNodes,
				});
			}

			return newAST;
		},
	};
}
