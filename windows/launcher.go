// Stream Lights starts its bundled Windows runtime next to the executable.
package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

func launch() error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	dir := filepath.Dir(executable)
	node := filepath.Join(dir, "runtime", "node.exe")
	entry := filepath.Join(dir, "app", "src", "main.mjs")
	for _, file := range []string{node, entry} {
		if _, err := os.Stat(file); err != nil {
			return fmt.Errorf("Распакуйте весь ZIP в одну папку и снова откройте Stream Lights.exe")
		}
	}

	program := exec.Command(node, entry, "--windows")
	program.Dir = dir
	program.Stdin, program.Stdout, program.Stderr = os.Stdin, os.Stdout, os.Stderr
	return program.Run()
}

func main() {
	if err := launch(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		fmt.Fprintln(os.Stderr, "Нажмите Enter, чтобы закрыть окно.")
		bufio.NewReader(os.Stdin).ReadString('\n')
		os.Exit(1)
	}
}
