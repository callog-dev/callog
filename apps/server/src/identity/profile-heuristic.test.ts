import { describe, expect, it } from "vitest";
import { matchProfiles, type MemberProfile, type PersonProfile } from "./profile-heuristic";

const member = (
  githubId: number,
  login: string,
  { names = [], personalEmails = [] }: { names?: string[]; personalEmails?: string[] } = {},
): MemberProfile => ({ githubId, login, names, personalEmails });
const person = (personId: string, name: string, workEmails: string[] = []): PersonProfile => ({
  personId,
  name,
  workEmails,
});

describe("matchProfiles", () => {
  it("matches a profile name to a person ignoring diacritics, case and word order", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["Jose Muller"] })],
        [person("p1", "Müller José"), person("p2", "Ana Lopez")],
      ),
    ).toEqual([{ githubId: 1, login: "zx81", personId: "p1", signals: ["name"] }]);
  });

  it("matches when one name adds a middle name to two shared words", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["Ivan Petrov"] })],
        [person("p1", "Ivan Sergeevich Petrov")],
      ),
    ).toEqual([{ githubId: 1, login: "zx81", personId: "p1", signals: ["name"] }]);
  });

  it("matches a login without its suffix and digits to a work email's local part", () => {
    const people = [
      person("p1", "Someone", ["john.smith@acme.com"]),
      person("p2", "Other", ["mary.jones@acme.com"]),
    ];
    for (const login of ["john-smith-acme", "johnsmith42", "John_Smith-dev"]) {
      expect(matchProfiles([member(1, login)], people)).toEqual([
        { githubId: 1, login, personId: "p1", signals: ["login"] },
      ]);
    }
    expect(matchProfiles([member(1, "smith-john")], people)).toEqual([]);
    expect(matchProfiles([member(1, "johnsmithson")], people)).toEqual([]);
  });

  it("does not suggest from a login that matches a one-word email alone", () => {
    expect(
      matchProfiles([member(1, "omar-dev")], [person("p1", "Omar H", ["omar@acme.com"])]),
    ).toEqual([]);
  });

  it("matches a personal email's local part to a work email's", () => {
    const people = [person("p1", "Someone", ["mary.jones@acme.com"])];
    expect(
      matchProfiles(
        [member(1, "zx81", { personalEmails: ["Mary_Jones+gh@mail.example"] })],
        people,
      ),
    ).toEqual([{ githubId: 1, login: "zx81", personId: "p1", signals: ["email"] }]);
    expect(
      matchProfiles(
        [member(1, "zx81", { personalEmails: ["mary.jones@users.noreply.github.com"] })],
        people,
      ),
    ).toEqual([]);
  });

  it("lists every kind of evidence that agrees on the person", () => {
    expect(
      matchProfiles(
        [
          member(1, "mary-jones-acme", {
            names: ["Mary Jones"],
            personalEmails: ["maryjones@mail.example"],
          }),
        ],
        [person("p1", "Mary Jones", ["mary.jones@acme.com"])],
      ),
    ).toEqual([
      {
        githubId: 1,
        login: "mary-jones-acme",
        personId: "p1",
        signals: ["name", "login", "email"],
      },
    ]);
  });

  it("lets a one-word name back up strong evidence for the same person", () => {
    expect(
      matchProfiles(
        [member(1, "omar-haddad", { names: ["Omar"] })],
        [person("p1", "Omar", ["omar.haddad@acme.com"])],
      ),
    ).toEqual([{ githubId: 1, login: "omar-haddad", personId: "p1", signals: ["name", "login"] }]);
  });

  it("does not suggest when strong evidence points to different people", () => {
    expect(
      matchProfiles(
        [member(1, "john-smith", { names: ["Mary Jones"] })],
        [person("p1", "Mary Jones"), person("p2", "J S", ["john.smith@acme.com"])],
      ),
    ).toEqual([]);
  });

  it("does not suggest when two members fit one person by different evidence", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["Mary Jones"] }), member(2, "mary-jones")],
        [person("p1", "Mary Jones", ["mary.jones@acme.com"])],
      ),
    ).toEqual([]);
  });

  it("keeps a full-name match when someone else is named by one of its words", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["Mary Jones"] })],
        [person("p1", "Mary Jones"), person("p2", "Mary")],
      ),
    ).toEqual([{ githubId: 1, login: "zx81", personId: "p1", signals: ["name"] }]);
  });

  it("does not suggest when a common name fits several people", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["John Smith"] })],
        [person("p1", "John Smith"), person("p2", "Smith John")],
      ),
    ).toEqual([]);
  });

  it("does not suggest when several members point to the same person", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["John Smith"] }), member(2, "qq", { names: ["John Smith"] })],
        [person("p1", "John Smith")],
      ),
    ).toEqual([]);
  });

  it("does not suggest from a one-word name alone, even when it is unique", () => {
    expect(
      matchProfiles(
        [member(1, "zx81", { names: ["Omar"] })],
        [person("p1", "Omar", ["omar@acme.com"]), person("p2", "Omar Haddad")],
      ),
    ).toEqual([]);
    expect(matchProfiles([member(1, "zx81", { names: ["Omar"] })], [person("p1", "Omar")])).toEqual(
      [],
    );
  });
});
