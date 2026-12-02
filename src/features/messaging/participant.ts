export const unavailableParticipant = (person: { display_name: string }) => /^(Account [0-9a-f-]{36}|Unavailable account)$/i.test(person.display_name)
