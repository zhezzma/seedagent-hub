export class SpaceValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SpaceValidationError";
    }
}

export class SpaceNotFoundError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SpaceNotFoundError";
    }
}

export class SpaceConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SpaceConflictError";
    }
}
