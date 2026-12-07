// Zig source facts for Archify Code Analysis.
//
// Usage: extract.zig <snapshot-dir>
//
// The snapshot directory is created by the adapter from captured bytes: it
// holds one file per analyzed source plus `.archify-files.txt`, the POSIX
// relative paths in the order they were captured. This helper only parses
// those bytes with the Zig parser; it never reads the analyzed checkout and
// never executes project code.
//
// Facts emitted: per-file LOC, `@import` string specifiers with lines,
// function declarations with line ranges, cyclomatic complexity and brace
// nesting, module-scope declarations as symbols, and parse errors.
const std = @import("std");
const builtin = @import("builtin");
const Ast = std.zig.Ast;

const FnFacts = struct {
    name: []const u8,
    qualname: []const u8,
    line: usize,
    end_line: usize,
    complexity: u32,
    nesting: u32,
    deepest_line: usize,
};

const SymbolFacts = struct {
    name: []const u8,
    kind: []const u8,
    line: usize,
};

const ImportFacts = struct {
    specifier: []const u8,
    line: usize,
};

const ParseError = struct {
    message: []const u8,
};

const FileFacts = struct {
    path: []const u8,
    loc: usize,
    functions: std.ArrayListUnmanaged(FnFacts) = .empty,
    symbols: std.ArrayListUnmanaged(SymbolFacts) = .empty,
    imports: std.ArrayListUnmanaged(ImportFacts) = .empty,
    errors: std.ArrayListUnmanaged(ParseError) = .empty,
};

const Context = struct {
    allocator: std.mem.Allocator,
    tree: Ast,
    file: *FileFacts,
};

fn tokenLine(tree: Ast, token: Ast.TokenIndex) usize {
    return tree.tokenLocation(0, token).line + 1;
}

fn isContainer(tag: Ast.Node.Tag) bool {
    return switch (tag) {
        .container_decl, .container_decl_trailing, .container_decl_two,
        .container_decl_two_trailing, .container_decl_arg, .container_decl_arg_trailing,
        .tagged_union, .tagged_union_trailing, .tagged_union_two,
        .tagged_union_two_trailing, .tagged_union_enum_tag, .tagged_union_enum_tag_trailing => true,
        else => false,
    };
}

fn qualify(allocator: std.mem.Allocator, prefix: []const u8, name: []const u8) error{OutOfMemory}![]const u8 {
    if (prefix.len == 0) return allocator.dupe(u8, name);
    return std.fmt.allocPrint(allocator, "{s}{s}", .{ prefix, name });
}

const Metrics = struct { complexity: u32, nesting: u32, deepest_line: usize };

// Branches are counted from tokens inside the function body: control-flow
// keywords, error/optional unwinding, boolean short-circuit operators and
// every switch prong (`=>`). Brace depth at the body block measures nesting;
// struct and array literal braces contribute, which the adapter documents as a
// source-level approximation rather than a semantic nesting tree.
fn measure(ctx: *Context, body: Ast.Node.Index) Metrics {
    const tree = ctx.tree;
    const end = tree.lastToken(body);
    var i = tree.firstToken(body);
    var complexity: u32 = 1;
    var depth: u32 = 0;
    var max_depth: u32 = 0;
    var deepest_line: usize = tokenLine(tree, i);
    while (i <= end) : (i += 1) {
        switch (tree.tokenTag(i)) {
            .keyword_if, .keyword_while, .keyword_for, .keyword_catch, .keyword_orelse, .keyword_and, .keyword_or, .arrow, .l_brace => {},
            else => continue,
        }
        switch (tree.tokenTag(i)) {
            .l_brace => {
                depth += 1;
                // The function body block itself is depth 1; nesting counts
                // blocks opened inside it.
                const extra = depth - 1;
                if (extra > max_depth) {
                    max_depth = extra;
                    deepest_line = tokenLine(tree, i);
                }
            },
            .r_brace => {
                if (depth > 0) depth -= 1;
            },
            else => complexity += 1,
        }
    }
    return .{ .complexity = complexity, .nesting = max_depth, .deepest_line = deepest_line };
}

fn walkContainer(ctx: *Context, members: []const Ast.Node.Index, prefix: []const u8) error{OutOfMemory}!void {
    for (members) |member| try walkDecl(ctx, member, prefix);
}

fn walkDecl(ctx: *Context, node: Ast.Node.Index, prefix: []const u8) error{OutOfMemory}!void {
    const tree = ctx.tree;
    switch (tree.nodeTag(node)) {
        .fn_decl => {
            var proto_buffer: [1]Ast.Node.Index = undefined;
            const proto = tree.fullFnProto(&proto_buffer, node) orelse return;
            const name_token = proto.name_token orelse return;
            const name = tree.tokenSlice(name_token);
            const body = tree.nodeData(node).node_and_node[1];
            const metrics = measure(ctx, body);
            try ctx.file.functions.append(ctx.allocator, .{
                .name = name,
                .qualname = try qualify(ctx.allocator, prefix, name),
                .line = tokenLine(tree, proto.ast.fn_token),
                .end_line = tokenLine(tree, tree.lastToken(node)),
                .complexity = metrics.complexity,
                .nesting = metrics.nesting,
                .deepest_line = metrics.deepest_line,
            });
            try ctx.file.symbols.append(ctx.allocator, .{
                .name = name,
                .kind = "function",
                .line = tokenLine(tree, name_token),
            });
        },
        .simple_var_decl => {
            const init = tree.nodeData(node).opt_node_and_opt_node[1].unwrap();
            try walkVarDecl(ctx, node, init, prefix);
        },
        .local_var_decl, .global_var_decl => {
            const init = tree.nodeData(node).extra_and_opt_node[1].unwrap();
            try walkVarDecl(ctx, node, init, prefix);
        },
        .aligned_var_decl => {
            const init = tree.nodeData(node).node_and_opt_node[1].unwrap();
            try walkVarDecl(ctx, node, init, prefix);
        },
        .container_field_init => {
            const init = tree.nodeData(node).node_and_opt_node[1].unwrap() orelse return;
            try walkContainerValue(ctx, init, prefix);
        },
        .container_field => {
            const extra = tree.nodeData(node).node_and_extra[1];
            const field = tree.extraData(extra, Ast.Node.ContainerField);
            try walkContainerValue(ctx, field.value_expr, prefix);
        },
        else => {},
    }
}

fn walkVarDecl(ctx: *Context, node: Ast.Node.Index, init: ?Ast.Node.Index, prefix: []const u8) error{OutOfMemory}!void {
    const tree = ctx.tree;
    const name_token = tree.nodeMainToken(node) + 1;
    if (tree.tokenTag(name_token) != .identifier) return;
    const name = tree.tokenSlice(name_token);
    try ctx.file.symbols.append(ctx.allocator, .{
        .name = name,
        .kind = "variable",
        .line = tokenLine(tree, name_token),
    });
    const value = init orelse return;
    const child_prefix = try std.fmt.allocPrint(ctx.allocator, "{s}{s}.", .{ prefix, name });
    try walkContainerValue(ctx, value, child_prefix);
}

fn walkContainerValue(ctx: *Context, node: Ast.Node.Index, prefix: []const u8) error{OutOfMemory}!void {
    const tree = ctx.tree;
    if (!isContainer(tree.nodeTag(node))) return;
    var buffer: [2]Ast.Node.Index = undefined;
    const decl = tree.fullContainerDecl(&buffer, node) orelse return;
    try walkContainer(ctx, decl.ast.members, prefix);
}

fn collectImports(ctx: *Context) error{OutOfMemory}!void {
    const tree = ctx.tree;
    var i: Ast.TokenIndex = 0;
    while (i < tree.tokens.len) : (i += 1) {
        if (tree.tokenTag(i) != .builtin) continue;
        if (!std.mem.eql(u8, tree.tokenSlice(i), "@import")) continue;
        if (i + 2 >= tree.tokens.len) continue;
        if (tree.tokenTag(i + 1) != .l_paren) continue;
        if (tree.tokenTag(i + 2) != .string_literal) continue;
        const literal = tree.tokenSlice(i + 2);
        if (literal.len < 2) continue;
        try ctx.file.imports.append(ctx.allocator, .{
            .specifier = literal[1 .. literal.len - 1],
            .line = tokenLine(tree, i),
        });
    }
}

fn writeJsonString(writer: *std.Io.Writer, value: []const u8) !void {
    try writer.writeByte('"');
    for (value) |byte| {
        switch (byte) {
            '"' => try writer.writeAll("\\\""),
            '\\' => try writer.writeAll("\\\\"),
            '\n' => try writer.writeAll("\\n"),
            '\r' => try writer.writeAll("\\r"),
            '\t' => try writer.writeAll("\\t"),
            else => if (byte < 0x20) {
                try writer.print("\\u{x:0>4}", .{byte});
            } else {
                try writer.writeByte(byte);
            },
        }
    }
    try writer.writeByte('"');
}

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    const io = init.io;
    var arena_state = std.heap.ArenaAllocator.init(gpa);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    var args = std.process.Args.iterate(init.minimal.args);
    _ = args.next();
    const snapshot_dir = args.next() orelse {
        std.debug.print("usage: extract.zig <snapshot-dir>\n", .{});
        return error.MissingSnapshotDirectory;
    };

    var stdout_buffer: [65536]u8 = undefined;
    var stdout = std.Io.File.stdout().writerStreaming(io, &stdout_buffer);
    const out = &stdout.interface;
    defer out.flush() catch {};

    const manifest_path = try std.fmt.allocPrint(arena, "{s}/.archify-files.txt", .{snapshot_dir});
    const manifest = std.Io.Dir.cwd().readFileAlloc(io, manifest_path, arena, .limited(16 * 1024 * 1024)) catch |err| {
        try out.print("{{\"error\":\"manifest: {s}\"}}\n", .{@errorName(err)});
        try out.flush();
        return err;
    };

    var files: std.ArrayListUnmanaged(FileFacts) = .empty;
    defer {
        for (files.items) |*file| {
            file.functions.deinit(arena);
            file.symbols.deinit(arena);
            file.imports.deinit(arena);
            file.errors.deinit(arena);
        }
        files.deinit(arena);
    }

    var lines = std.mem.splitScalar(u8, manifest, '\n');
    while (lines.next()) |raw_line| {
        const rel = std.mem.trim(u8, raw_line, " \t\r");
        if (rel.len == 0) continue;
        const abs_path = try std.fmt.allocPrint(arena, "{s}/{s}", .{ snapshot_dir, rel });
        const bytes = std.Io.Dir.cwd().readFileAlloc(io, abs_path, arena, .limited(64 * 1024 * 1024)) catch |err| {
            var file = FileFacts{ .path = try arena.dupe(u8, rel), .loc = 0 };
            try file.errors.append(arena, .{ .message = try std.fmt.allocPrint(arena, "read: {s}", .{@errorName(err)}) });
            try files.append(arena, file);
            continue;
        };
        const source = try arena.allocSentinel(u8, bytes.len, 0);
        @memcpy(source, bytes);
        var file = FileFacts{ .path = try arena.dupe(u8, rel), .loc = countLines(bytes) };
        var tree = Ast.parse(arena, source, .{}) catch |err| {
            try file.errors.append(arena, .{ .message = try std.fmt.allocPrint(arena, "parse: {s}", .{@errorName(err)}) });
            try files.append(arena, file);
            continue;
        };
        var ctx = Context{ .allocator = arena, .tree = tree, .file = &file };
        try collectImports(&ctx);
        try walkContainer(&ctx, tree.rootDecls(), "");
        for (tree.errors) |parse_error| {
            try file.errors.append(arena, .{
                .message = try std.fmt.allocPrint(arena, "{s} at line {d}", .{ @tagName(parse_error.tag), tokenLine(tree, parse_error.token) }),
            });
        }
        try files.append(arena, file);
    }

    try out.print("{{\"version\":\"{s}\",\"files\":[", .{builtin.zig_version_string});
    for (files.items, 0..) |file, file_index| {
        if (file_index != 0) try out.writeAll(",");
        try out.writeAll("{\"path\":");
        try writeJsonString(out, file.path);
        try out.print(",\"loc\":{d},\"functions\":[", .{file.loc});
        for (file.functions.items, 0..) |fn_item, index| {
            if (index != 0) try out.writeAll(",");
            try out.writeAll("{\"name\":");
            try writeJsonString(out, fn_item.name);
            try out.writeAll(",\"qualname\":");
            try writeJsonString(out, fn_item.qualname);
            try out.print(",\"line\":{d},\"endLine\":{d},\"complexity\":{d},\"nesting\":{d},\"deepestLine\":{d}}}", .{
                fn_item.line, fn_item.end_line, fn_item.complexity, fn_item.nesting, fn_item.deepest_line,
            });
        }
        try out.writeAll("],\"symbols\":[");
        for (file.symbols.items, 0..) |symbol, index| {
            if (index != 0) try out.writeAll(",");
            try out.writeAll("{\"name\":");
            try writeJsonString(out, symbol.name);
            try out.writeAll(",\"kind\":");
            try writeJsonString(out, symbol.kind);
            try out.print(",\"line\":{d}}}", .{symbol.line});
        }
        try out.writeAll("],\"imports\":[");
        for (file.imports.items, 0..) |import_edge, index| {
            if (index != 0) try out.writeAll(",");
            try out.writeAll("{\"specifier\":");
            try writeJsonString(out, import_edge.specifier);
            try out.print(",\"line\":{d}}}", .{import_edge.line});
        }
        try out.writeAll("],\"parse_errors\":[");
        for (file.errors.items, 0..) |parse_error, index| {
            if (index != 0) try out.writeAll(",");
            try out.writeAll("{\"message\":");
            try writeJsonString(out, parse_error.message);
            try out.writeAll("}");
        }
        try out.writeAll("]}");
    }
    try out.print("],\"compiler\":\"{s}\"}}\n", .{builtin.zig_version_string});
    try out.flush();
}

fn countLines(bytes: []const u8) usize {
    if (bytes.len == 0) return 0;
    var count: usize = 1;
    for (bytes) |byte| {
        if (byte == '\n') count += 1;
    }
    if (bytes[bytes.len - 1] == '\n') count -= 1;
    return count;
}
