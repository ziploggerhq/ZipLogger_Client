package dev.ziplogger.botprotection;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;

/** The version sent in reports is a constant; this keeps it equal to the artifact version in pom.xml. */
class VersionTest {
    @Test
    void libraryVersionMatchesThePom() throws Exception {
        String pom = Files.readString(Path.of(System.getProperty("basedir", "."), "pom.xml"));
        Matcher m = Pattern.compile("<artifactId>ziplogger</artifactId>\\s*<version>([^<]+)</version>").matcher(pom);
        m.find();
        assertEquals(m.group(1), PolicyClient.LIBRARY_VERSION);
    }
}
