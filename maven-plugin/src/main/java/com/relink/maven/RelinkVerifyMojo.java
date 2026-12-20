package com.relink.maven;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import org.apache.maven.plugin.AbstractMojo;
import org.apache.maven.plugin.MojoExecutionException;
import org.apache.maven.plugin.MojoFailureException;
import org.apache.maven.plugins.annotations.LifecyclePhase;
import org.apache.maven.plugins.annotations.Mojo;
import org.apache.maven.plugins.annotations.Parameter;
import org.apache.maven.project.MavenProject;

/**
 * Runs the ReLink CLI for the current repository and fails the build when the
 * candidate ref regresses. The CLI is resolved from relink.command, or
 * "npx --yes relink-cli" by default. Node.js 18+ must be available.
 */
@Mojo(name = "verify", defaultPhase = LifecyclePhase.VERIFY, threadSafe = true, aggregator = true)
public class RelinkVerifyMojo extends AbstractMojo {

    @Parameter(defaultValue = "${project}", readonly = true, required = true)
    private MavenProject project;

    @Parameter(property = "relink.config")
    private String configPath;

    @Parameter(property = "relink.base")
    private String base;

    @Parameter(property = "relink.candidate")
    private String candidate;

    @Parameter(property = "relink.project")
    private String projectPath;

    @Parameter(property = "relink.ecosystem")
    private String ecosystem;

    @Parameter(property = "relink.executor")
    private String executor;

    @Parameter(property = "relink.network")
    private String network;

    @Parameter(property = "relink.evidence")
    private String evidencePath;

    @Parameter(property = "relink.module")
    private String module;

    @Parameter(property = "relink.testFilter")
    private String testFilter;

    @Parameter(property = "relink.noLinkage", defaultValue = "false")
    private boolean noLinkage;

    @Parameter(property = "relink.failOnRegression", defaultValue = "true")
    private boolean failOnRegression;

    @Parameter(property = "relink.failOnUnverified", defaultValue = "false")
    private boolean failOnUnverified;

    @Parameter(property = "relink.command", defaultValue = "npx --yes relink-cli")
    private String command;

    private static String resolve(File basedir, String value) {
        File file = new File(value);
        return file.isAbsolute() ? file.getPath() : new File(basedir, value).getAbsolutePath();
    }

    @Override
    public void execute() throws MojoExecutionException, MojoFailureException {
        File basedir = project.getBasedir();
        File target = new File(project.getBuild().getDirectory());
        if (!target.exists() && !target.mkdirs()) {
            throw new MojoExecutionException("cannot create " + target);
        }

        List<String> args = new ArrayList<>(Arrays.asList(command.trim().split("\\s+")));
        args.add("--repo");
        args.add(basedir.getAbsolutePath());
        if (configPath != null && !configPath.isBlank()) {
            args.add("--config");
            args.add(resolve(basedir, configPath));
        } else if (projectPath != null && !projectPath.isBlank()) {
            args.add("--project");
            args.add(projectPath);
        }
        if (base != null && !base.isBlank()) {
            args.add("--base");
            args.add(base);
        }
        if (candidate != null && !candidate.isBlank()) {
            args.add("--candidate");
            args.add(candidate);
        }
        if (ecosystem != null && !ecosystem.isBlank()) {
            args.add("--ecosystem");
            args.add(ecosystem);
        }
        if (executor != null && !executor.isBlank()) {
            args.add("--executor");
            args.add(executor);
        }
        if (network != null && !network.isBlank()) {
            args.add("--network");
            args.add(network);
        }
        args.add("--out");
        args.add(new File(target, "relink-report.md").getAbsolutePath());
        args.add("--json");
        args.add(new File(target, "relink-summary.json").getAbsolutePath());
        if (evidencePath != null && !evidencePath.isBlank()) {
            args.add("--evidence");
            args.add(resolve(basedir, evidencePath));
        }

        if (module != null && !module.isBlank()) {
            args.add("--module");
            args.add(module);
        }
        if (testFilter != null && !testFilter.isBlank()) {
            args.add("--test-filter");
            args.add(testFilter);
        }
        if (noLinkage) {
            args.add("--no-linkage");
        }
        if (failOnRegression) {
            args.add("--fail-on-regression");
        }
        if (failOnUnverified) {
            args.add("--fail-on-unverified");
        }

        getLog().info("ReLink: " + String.join(" ", args));
        int exit;
        try {
            Process process = new ProcessBuilder(args)
                    .directory(basedir)
                    .inheritIO()
                    .start();
            exit = process.waitFor();
        } catch (IOException e) {
            throw new MojoExecutionException("failed to start ReLink: " + e.getMessage(), e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new MojoExecutionException("interrupted while running ReLink", e);
        }

        if (exit != 0) {
            throw new MojoFailureException(
                    "ReLink detected a regression or could not verify the upgrade. See "
                            + new File(target, "relink-report.md"));
        }
    }
}
